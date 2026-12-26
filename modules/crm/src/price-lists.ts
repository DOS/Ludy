// SPDX-License-Identifier: AGPL-3.0-only
// Customer-Group & Loyalty-Tier Price Lists and Multi-Line Combo Bundles (#12509, Wave G5):
// - Owner/admin managed org-scoped Price Lists (ludy_crm.price_list) with per-item fixed or % discount overrides,
//   optional min_quantity breaks, and optional floor_unit_price for non-blocking margin warnings.
// - Owner/admin managed Multi-Line Combo Bundles (ludy_crm.item_bundle & ludy_crm.item_bundle_line) with
//   sum_lines, fixed_bundle_price (deterministic Decimal remainder allocation), or percent_discount pricing.
// - Deterministic price resolution precedence: explicit Contact/Company party_profile.price_list_id ->
//   Wave F5 effective loyalty_tier.price_list_id -> default catalog/preset price.
// - All arithmetic uses Decimal (@ludy/l10n-vn); zero JS float arithmetic; zero PII in ctx.audit().
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  computeLineTotals,
  Decimal,
  money,
  normalizeVatRate,
  sumLineTotals,
  type DecimalValue,
} from '@ludy/l10n-vn';
import {
  CRM_PRICE_LIST_ITEMS_MAX,
  CURRENCY_MINOR_UNITS,
  QUOTE_DEFAULT_VAT,
  zItemBundleCreate,
  zItemBundleDetail,
  zItemBundleExpandInput,
  zItemBundleExpandResult,
  zItemBundleListQuery,
  zItemBundleListResult,
  zItemBundleRef,
  zItemBundleSetStatus,
  zItemBundleSummary,
  zItemBundleUpdate,
  zPartyPriceListSet,
  zPartyPriceListSetResult,
  zPriceListCreate,
  zPriceListDetail,
  zPriceListItem,
  zPriceListItemDelete,
  zPriceListItemUpsert,
  zPriceListListQuery,
  zPriceListListResult,
  zPriceListRef,
  zPriceListResolveForPartyInput,
  zPriceListResolveForPartyResult,
  zPriceListSetStatus,
  zPriceListSummary,
  zPriceListUpdate,
  type CrmBundleLinePriceSource,
  type CrmItemBundlePricingMode,
  type CrmItemBundleStatus,
  type CrmPriceAppliedRule,
  type CrmPriceListItemPricingMode,
  type CrmPriceListItemTargetKind,
  type CrmPriceListStatus,
  type ItemBundleDetail,
  type ItemBundleExpandedLine,
  type ItemBundleExpandResult,
  type ItemBundleLine,
  type ItemBundleLineInput,
  type ItemBundleListResult,
  type ItemBundleSummary,
  type PartyPriceListSetResult,
  type PriceListDetail,
  type PriceListItem,
  type PriceListListResult,
  type PriceListResolveForPartyResult,
  type PriceListSummary,
  type PriceResolveLineRequest,
  type PriceResolveLineResult,
  type ResolvedPartyPriceListInfo,
  type SuggestedBundle,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { loadEffectiveLoyaltyConfig, resolveLoyaltyTierProgress } from './loyalty.ts';
import { loadOrgBaseCurrency } from './org-currency.ts';
import { resolveCanonicalPartyClusterIds } from './party-cluster.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const DAY_MS = 86_400_000;
const ROLLING_WINDOW_DAYS = 365;
const MAX_SUGGESTED_BUNDLES = 5;

type DbReader = Pick<QueryContext, 'trx' | 'orgId'> | Pick<CommandContext, 'trx' | 'orgId'>;

export function trimPriceDecimal(value: string | DecimalValue, maxDecimals = 8): string {
  const d = value instanceof Decimal ? value : money(value);
  if (d.isZero()) return '0';
  const fixed = d.toFixed(maxDecimals);
  if (!fixed.includes('.')) return fixed;
  return fixed.replace(/\.?0+$/, '');
}

export function normalizePriceItemKey(label: string): string {
  return label.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 240);
}

function foldForMatch(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function deriveItemKey(
  targetKind: CrmPriceListItemTargetKind,
  stockItemId: string | null,
  quotePresetId: string | null,
  itemLabel: string,
): string {
  if (targetKind === 'stock_item') {
    if (!stockItemId) throw new DomainError('VALIDATION', 422, 'Thiếu mã hàng hóa cho quy tắc giá');
    return stockItemId;
  }
  if (targetKind === 'quote_preset') {
    if (!quotePresetId) throw new DomainError('VALIDATION', 422, 'Thiếu mẫu hạng mục báo giá cho quy tắc giá');
    return quotePresetId;
  }
  const key = normalizePriceItemKey(itemLabel);
  if (key === '') throw new DomainError('VALIDATION', 422, 'Tên hạng mục không được để trống');
  return key;
}

function assertHumanManager(actor: CommandContext['actor']): string {
  if (actor.type !== 'user' || actor.mcp) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới quản lý được bảng giá và gói combo');
  }
  return actor.userId;
}

function pgCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function isoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function minorUnitsFor(currency: string): number {
  return CURRENCY_MINOR_UNITS[currency.trim().toUpperCase()] ?? 0;
}

// ============================================================================
// Pure Deterministic Price Resolution & Bundle Expansion (Decimal.js only)
// ============================================================================

export interface PriceListRuleCandidate {
  targetKind: CrmPriceListItemTargetKind;
  stockItemId: string | null;
  quotePresetId: string | null;
  itemKey: string;
  unit?: string | null;
  minQuantity: string;
  pricingMode: CrmPriceListItemPricingMode;
  fixedUnitPrice: string | null;
  discountPercent: string | null;
  floorUnitPrice: string | null;
}

function normalizeUnitKey(value: string | null | undefined): string {
  return value ? value.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ') : '';
}

function unitMatchesRule(ruleUnit: string | null | undefined, lineUnit: string | null | undefined): boolean {
  const r = normalizeUnitKey(ruleUnit);
  if (!r) return true;
  const l = normalizeUnitKey(lineUnit);
  if (!l) return false;
  return r === l;
}

function pickBestQuantityBreak(
  candidates: readonly PriceListRuleCandidate[],
  quantity: DecimalValue,
): PriceListRuleCandidate | null {
  let best: PriceListRuleCandidate | null = null;
  let bestMin: DecimalValue | null = null;
  for (const c of candidates) {
    const minQ = money(c.minQuantity);
    if (quantity.gte(minQ)) {
      if (bestMin === null || minQ.gt(bestMin)) {
        best = c;
        bestMin = minQ;
      }
    }
  }
  return best;
}

/**
 * Pure deterministic customer unit-price resolver using Decimal (@ludy/l10n-vn).
 * Matching order within the active price list:
 *   1. stock_item rule (highest min_quantity <= quantity)
 *   2. quote_preset rule (highest min_quantity <= quantity)
 *   3. normalized description rule (highest min_quantity <= quantity)
 *   4. price list default_discount_percent on baseUnitPrice
 *   5. baseUnitPrice unchanged
 * Computes floorUnitPrice and belowFloor warning whenever manualUnitPrice < floorUnitPrice.
 */
export function resolveCustomerUnitPrice(args: {
  priceList: { defaultDiscountPercent: string } | null;
  items: readonly PriceListRuleCandidate[];
  line: PriceResolveLineRequest;
  minorUnits?: number;
}): PriceResolveLineResult {
  const { priceList, items, line } = args;
  const qty = money(line.quantity);
  const basePrice = line.baseUnitPrice ? money(line.baseUnitPrice) : null;
  const manualPrice = line.manualUnitPrice != null ? money(line.manualUnitPrice) : null;

  let matched: PriceListRuleCandidate | null = null;
  if (priceList) {
    const unitCompatible = items.filter((i) => unitMatchesRule(i.unit, line.unit));
    if (line.stockItemId) {
      matched = pickBestQuantityBreak(
        unitCompatible.filter((i) => i.targetKind === 'stock_item' && i.stockItemId === line.stockItemId),
        qty,
      );
    }
    if (!matched && line.quotePresetId) {
      matched = pickBestQuantityBreak(
        unitCompatible.filter((i) => i.targetKind === 'quote_preset' && i.quotePresetId === line.quotePresetId),
        qty,
      );
    }
    if (!matched && line.description && line.description.trim() !== '') {
      const descKey = normalizePriceItemKey(line.description);
      matched = pickBestQuantityBreak(
        unitCompatible.filter((i) => i.targetKind === 'description' && i.itemKey === descKey),
        qty,
      );
    }
  }

  let resolvedUnitPrice: string | null = null;
  let floorUnitPrice: string | null = null;
  let appliedRule: CrmPriceAppliedRule = 'none';
  let matchedMinQuantity: string | null = null;
  let discountPercent: string | null = null;

  if (matched) {
    matchedMinQuantity = trimPriceDecimal(matched.minQuantity, 6);
    if (matched.pricingMode === 'fixed' && matched.fixedUnitPrice !== null) {
      resolvedUnitPrice = trimPriceDecimal(matched.fixedUnitPrice, 8);
      appliedRule = 'item_fixed';
    } else if (matched.pricingMode === 'percent_discount' && matched.discountPercent !== null) {
      appliedRule = 'item_percent_discount';
      discountPercent = trimPriceDecimal(matched.discountPercent, 4);
      if (basePrice !== null && basePrice.gt(0)) {
        const factor = new Decimal(100).minus(money(matched.discountPercent)).div(100);
        // Keep 8-decimal unit-price precision so sub-minor-unit prices (e.g. $0.125 * 0.9 = $0.1125) never undercharge or round to 0;
        // computeLineTotals rounds line amounts to the currency's minor units.
        const computed = basePrice.times(factor).toDecimalPlaces(8, Decimal.ROUND_HALF_UP);
        resolvedUnitPrice = trimPriceDecimal(computed, 8);
      }
    }
    floorUnitPrice =
      matched.floorUnitPrice !== null ? trimPriceDecimal(matched.floorUnitPrice, 8) : resolvedUnitPrice;
  } else if (priceList && money(priceList.defaultDiscountPercent).gt(0)) {
    appliedRule = 'list_default_discount';
    discountPercent = trimPriceDecimal(priceList.defaultDiscountPercent, 4);
    if (basePrice !== null && basePrice.gt(0)) {
      const factor = new Decimal(100).minus(money(priceList.defaultDiscountPercent)).div(100);
      const computed = basePrice.times(factor).toDecimalPlaces(8, Decimal.ROUND_HALF_UP);
      resolvedUnitPrice = trimPriceDecimal(computed, 8);
      floorUnitPrice = resolvedUnitPrice;
    }
  } else if (basePrice !== null && basePrice.gt(0)) {
    appliedRule = 'base_default';
    resolvedUnitPrice = trimPriceDecimal(basePrice, 8);
    floorUnitPrice = null;
  }

  const belowFloor =
    manualPrice !== null && floorUnitPrice !== null ? manualPrice.lt(money(floorUnitPrice)) : false;

  return {
    lineKey: line.lineKey ?? null,
    resolvedUnitPrice,
    floorUnitPrice,
    appliedRule,
    matchedMinQuantity,
    discountPercent,
    belowFloor,
  };
}

export interface BundleLineSpec {
  lineNo: number;
  stockItemId: string | null;
  quotePresetId: string | null;
  description: string;
  unit: string | null;
  quantity: string;
  unitPrice: string;
  vatRate: string;
}

function bundlePriceNotExact(): DomainError {
  return new DomainError(
    'ITEM_BUNDLE_PRICE_NOT_EXACT',
    422,
    'Không thể chia đúng giá trọn gói cho các dòng hàng với số lượng này. Hãy đổi giá gói hoặc số lượng',
  );
}

/**
 * Pure deterministic expansion of a multi-line Combo Bundle into quote/order lines using Decimal (@ludy/l10n-vn).
 * - sum_lines: applies customer's active price list (if same currency) per component line, else keeps bundle line price.
 * - percent_discount: applies bundle discount_percent to each component line's unit price.
 * - fixed_bundle_price: proportionally allocates exact bundle_price across component lines with exact Decimal remainder
 *   on the final line so sum(line.amount) equals bundle_price * multiplier to the exact minor unit while keeping every
 *   line's unit_price > 0. Throws ITEM_BUNDLE_PRICE_NOT_EXACT when the allocation cannot reach that sum.
 */
export function expandItemBundleLines(args: {
  pricingMode: CrmItemBundlePricingMode;
  bundlePrice: string | null;
  discountPercent: string | null;
  currency: string;
  lines: readonly BundleLineSpec[];
  multiplier: string;
  priceList: { defaultDiscountPercent: string } | null;
  priceListItems: readonly PriceListRuleCandidate[];
}): { lines: ItemBundleExpandedLine[]; subtotal: string; vatAmount: string; total: string } {
  const { pricingMode, bundlePrice, discountPercent, currency, lines, multiplier, priceList, priceListItems } = args;
  const minorUnits = minorUnitsFor(currency);
  const mult = money(multiplier);
  const minMinorUnit = new Decimal(10).pow(-minorUnits);
  const minPositivePrice = new Decimal('0.00000001');

  const scaled = lines.map((line) => {
    const qty = money(line.quantity).times(mult);
    const baseUnit = money(line.unitPrice);
    return {
      ...line,
      scaledQty: qty,
      scaledQtyStr: trimPriceDecimal(qty, 6),
      baseUnit,
      baseAmount: qty.times(baseUnit),
    };
  });

  const expanded: ItemBundleExpandedLine[] = [];

  if (pricingMode === 'fixed_bundle_price' && bundlePrice !== null) {
    const targetSubtotal = money(bundlePrice).times(mult).toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
    const baseSum = scaled.reduce((acc, s) => acc.plus(s.baseAmount), new Decimal(0));
    const canEnforceMinMinor = targetSubtotal.gte(minMinorUnit.times(scaled.length));
    const minLineAmount = canEnforceMinMinor ? minMinorUnit : new Decimal(0);

    // The unit price keeps 8 decimals, so on a large quantity a line amount can miss its allocation. Every step below
    // works with the amount computeLineTotals really charges, never with the allocation it was asked to reach.
    const priceLine = (s: (typeof scaled)[number], target: DecimalValue) => {
      const at = (rounding: typeof Decimal.ROUND_HALF_UP | typeof Decimal.ROUND_DOWN) => {
        let price = target.div(money(s.scaledQtyStr)).toDecimalPlaces(8, rounding);
        if (price.lte(0)) price = minPositivePrice;
        const unitPrice = trimPriceDecimal(price, 8);
        const totals = computeLineTotals({
          quantity: s.scaledQtyStr,
          unitPrice,
          discountPercent: '0',
          vatRate: s.vatRate,
          minorUnits,
        });
        return { unitPrice, totals, amount: money(totals.amount) };
      };
      const nearest = at(Decimal.ROUND_HALF_UP);
      return nearest.amount.gt(target) ? at(Decimal.ROUND_DOWN) : nearest;
    };

    // A scaled quantity that rounds to 0 at 6 decimals cannot carry any part of the price.
    if (scaled.some((s) => money(s.scaledQtyStr).lte(0))) throw bundlePriceNotExact();

    let allocated = new Decimal(0);
    const priced = scaled.map((s, i) => {
      const remaining = targetSubtotal.minus(allocated);
      const remainingLines = scaled.length - 1 - i;
      let lineAlloc: DecimalValue = remaining;
      if (remainingLines > 0) {
        const share = baseSum.gt(0) ? targetSubtotal.times(s.baseAmount).div(baseSum) : targetSubtotal.div(scaled.length);
        const maxForThis = remaining.minus(minLineAmount.times(remainingLines));
        lineAlloc = Decimal.min(
          Decimal.max(share.toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP), minLineAmount),
          maxForThis,
        );
      }
      const line = priceLine(s, Decimal.max(lineAlloc, minLineAmount));
      allocated = allocated.plus(line.amount);
      return line;
    });

    // Settle what the last line could not absorb, from the largest quantity (coarsest amount steps) to the smallest
    // (finest), each line taking what brings the sum closer. Still off: refuse, never charge another price than the bundle's.
    // One greedy pass: when every quantity is too large to step by one minor unit (over 1,000,000 in USD) it may refuse a price
    // that an exhaustive search could split.
    let drift = targetSubtotal.minus(allocated);
    if (!drift.isZero()) {
      const coarsestFirst = scaled.map((s, i) => ({ s, i })).sort((x, y) => y.s.scaledQty.cmp(x.s.scaledQty));
      for (const { s, i } of coarsestFirst) {
        const current = priced[i]!.amount;
        const line = priceLine(s, Decimal.max(current.plus(drift), 0));
        const left = drift.minus(line.amount.minus(current));
        if (left.abs().gte(drift.abs())) continue;
        priced[i] = line;
        drift = left;
        if (drift.isZero()) break;
      }
      if (!drift.isZero()) throw bundlePriceNotExact();
    }

    scaled.forEach((s, i) => {
      const { unitPrice, totals } = priced[i]!;
      expanded.push({
        lineNo: s.lineNo,
        stockItemId: s.stockItemId,
        quotePresetId: s.quotePresetId,
        description: s.description,
        unit: s.unit,
        quantity: s.scaledQtyStr,
        unitPrice,
        floorUnitPrice: unitPrice,
        vatRate: s.vatRate,
        amount: totals.amount,
        vatAmount: totals.vatAmount,
        appliedPriceSource: 'bundle_fixed',
      });
    });
  } else {
    for (const s of scaled) {
      let unitPriceStr = trimPriceDecimal(s.baseUnit, 8);
      let floorUnitPrice: string | null = null;
      let appliedPriceSource: CrmBundleLinePriceSource = 'bundle_line';

      if (pricingMode === 'percent_discount' && discountPercent !== null) {
        const factor = new Decimal(100).minus(money(discountPercent)).div(100);
        const minUnitPrecision = new Decimal('0.00000001');
        let discounted = s.baseUnit.times(factor).toDecimalPlaces(8, Decimal.ROUND_HALF_UP);
        if (discounted.lte(0)) discounted = minUnitPrecision;
        unitPriceStr = trimPriceDecimal(discounted, 8);
        floorUnitPrice = unitPriceStr;
        appliedPriceSource = 'bundle_percent_discount';
      } else if (priceList) {
        const resolved = resolveCustomerUnitPrice({
          priceList,
          items: priceListItems,
          line: {
            stockItemId: s.stockItemId,
            quotePresetId: s.quotePresetId,
            description: s.description,
            unit: s.unit,
            quantity: s.scaledQtyStr,
            baseUnitPrice: trimPriceDecimal(s.baseUnit, 8),
          },
          minorUnits,
        });
        if (
          resolved.resolvedUnitPrice !== null &&
          money(resolved.resolvedUnitPrice).gt(0) &&
          resolved.appliedRule !== 'base_default' &&
          resolved.appliedRule !== 'none'
        ) {
          unitPriceStr = resolved.resolvedUnitPrice;
          floorUnitPrice = resolved.floorUnitPrice;
          appliedPriceSource = 'price_list';
        }
      }

      const totals = computeLineTotals({
        quantity: s.scaledQtyStr,
        unitPrice: unitPriceStr,
        discountPercent: '0',
        vatRate: s.vatRate,
        minorUnits,
      });
      expanded.push({
        lineNo: s.lineNo,
        stockItemId: s.stockItemId,
        quotePresetId: s.quotePresetId,
        description: s.description,
        unit: s.unit,
        quantity: s.scaledQtyStr,
        unitPrice: unitPriceStr,
        floorUnitPrice,
        vatRate: s.vatRate,
        amount: totals.amount,
        vatAmount: totals.vatAmount,
        appliedPriceSource,
      });
    }
  }

  const summed = sumLineTotals(expanded.map((l) => ({ amount: l.amount, vatAmount: l.vatAmount })));
  return {
    lines: expanded,
    subtotal: summed.subtotal,
    vatAmount: summed.vatAmount,
    total: summed.total,
  };
}

/**
 * Pure deterministic matcher that finds active org Combo Bundles mentioned in customer messages
 * (by exact case-insensitive bundle code token or accent-insensitive bundle name substring).
 * Runs identically when AI is off or paused (100% AI-off parity).
 */
export function matchSuggestedBundles(
  messages: readonly string[],
  bundles: readonly SuggestedBundle[],
): SuggestedBundle[] {
  if (messages.length === 0 || bundles.length === 0) return [];
  const combinedRaw = messages.join('\n').normalize('NFKC');
  const combinedFolded = foldForMatch(combinedRaw);
  if (combinedFolded === '') return [];

  const matched: SuggestedBundle[] = [];
  for (const bundle of bundles) {
    if (matched.length >= MAX_SUGGESTED_BUNDLES) break;
    const codeRe = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(bundle.code)}(?![A-Za-z0-9_-])`, 'i');
    const nameFolded = foldForMatch(bundle.name);
    const codeHit = codeRe.test(combinedRaw);
    const nameHit = nameFolded.length >= 3 && combinedFolded.includes(nameFolded);
    if (codeHit || nameHit) {
      matched.push(bundle);
    }
  }
  return matched;
}

// ============================================================================
// Database Read Helpers (Canonical Party Precedence & Bundle Summaries)
// ============================================================================

export interface LoadedPartyPriceList {
  info: ResolvedPartyPriceListInfo;
  priceList: { id: string; defaultDiscountPercent: string } | null;
  items: PriceListRuleCandidate[];
}

const DEFAULT_PRICE_LIST_INFO: ResolvedPartyPriceListInfo = {
  source: 'default',
  priceListId: null,
  priceListCode: null,
  priceListName: null,
  currency: null,
  defaultDiscountPercent: null,
  loyaltyTierCode: null,
  loyaltyTierName: null,
};

async function loadPriceListItemsForResolver(
  ctx: DbReader,
  priceListId: string,
): Promise<PriceListRuleCandidate[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_crm.price_list_item')
    .select([
      'target_kind',
      'stock_item_id',
      'quote_preset_id',
      'item_key',
      'unit',
      'min_quantity',
      'pricing_mode',
      'fixed_unit_price',
      'discount_percent',
      'floor_unit_price',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('price_list_id', '=', priceListId)
    .execute();

  return rows.map((r) => ({
    targetKind: r.target_kind as CrmPriceListItemTargetKind,
    stockItemId: r.stock_item_id,
    quotePresetId: r.quote_preset_id,
    itemKey: r.item_key,
    unit: r.unit,
    minQuantity: trimPriceDecimal(r.min_quantity, 6),
    pricingMode: r.pricing_mode as CrmPriceListItemPricingMode,
    fixedUnitPrice: r.fixed_unit_price !== null ? trimPriceDecimal(r.fixed_unit_price, 8) : null,
    discountPercent: r.discount_percent !== null ? trimPriceDecimal(r.discount_percent, 4) : null,
    floorUnitPrice: r.floor_unit_price !== null ? trimPriceDecimal(r.floor_unit_price, 8) : null,
  }));
}

/**
 * Resolves the active Price List for a party in the requested currency with strict deterministic precedence:
 *   1. Explicit Contact/Company party_profile.price_list_id (active & matching currency)
 *   2. Wave F5 effective loyalty_tier.price_list_id (active & matching currency)
 *   3. Default (no active price list)
 */
export async function resolvePartyPriceListInTrx(
  ctx: DbReader,
  partyId: string,
  currency: string,
): Promise<LoadedPartyPriceList> {
  const targetCurrency = currency.trim().toUpperCase();
  const partyRes = await sql<{ canonical_id: string; erased_at: Date | null }>`
    SELECT COALESCE(p.duplicate_of, p.id) AS canonical_id, p.erased_at
    FROM ludy_kernel.party p
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.id = ${partyId}::uuid
  `.execute(ctx.trx);
  const partyRow = partyRes.rows[0];
  if (!partyRow || partyRow.erased_at !== null) {
    throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hoặc công ty này');
  }
  const canonicalId = partyRow.canonical_id;

  // 1. Explicit Contact/Company assigned Price List.
  const explicitRes = await sql<{
    id: string;
    code: string;
    name: string;
    currency: string;
    default_discount_percent: string;
  }>`
    SELECT pl.id, pl.code, pl.name, pl.currency, pl.default_discount_percent::text AS default_discount_percent
    FROM ludy_crm.party_profile pp
    JOIN ludy_crm.price_list pl
      ON pl.org_id = pp.org_id
     AND pl.id = pp.price_list_id
    WHERE pp.org_id = ${ctx.orgId}::uuid
      AND pp.party_id = ${canonicalId}::uuid
      AND pl.status = 'active'
      AND pl.currency = ${targetCurrency}
    LIMIT 1
  `.execute(ctx.trx);

  const explicit = explicitRes.rows[0];
  if (explicit) {
    const items = await loadPriceListItemsForResolver(ctx, explicit.id);
    const defaultDiscountPercent = trimPriceDecimal(explicit.default_discount_percent, 4);
    return {
      info: {
        source: 'contact_price_list',
        priceListId: explicit.id,
        priceListCode: explicit.code,
        priceListName: explicit.name,
        currency: explicit.currency,
        defaultDiscountPercent,
        loyaltyTierCode: null,
        loyaltyTierName: null,
      },
      priceList: { id: explicit.id, defaultDiscountPercent },
      items,
    };
  }

  // 2. Wave F5 Effective Loyalty Tier linked Price List (computed live so rolling_12m & manual VIP overrides stay fresh).
  const loyaltyConfig = await loadEffectiveLoyaltyConfig(ctx);
  if (!loyaltyConfig.isDefault && loyaltyConfig.tiers.some((t) => t.priceListId !== null)) {
    const windowCutoff = new Date(Date.now() - ROLLING_WINDOW_DAYS * DAY_MS);
    const [clusterIds, plRow] = await Promise.all([
      resolveCanonicalPartyClusterIds(ctx, canonicalId),
      ctx.trx
        .selectFrom('ludy_crm.party_loyalty')
        .select(['manual_tier_id'])
        .where('org_id', '=', ctx.orgId)
        .where('party_id', '=', canonicalId)
        .executeTakeFirst(),
    ]);
    const liveSpendRes = await sql<{ ltv_total: string; window_spend: string }>`
      SELECT
        COALESCE(pg_catalog.sum(so.total), 0)::text AS ltv_total,
        COALESCE(
          pg_catalog.sum(so.total) FILTER (
            WHERE ${loyaltyConfig.windowMode === 'lifetime'} OR so.confirmed_at >= ${windowCutoff}::timestamptz
          ),
          0
        )::text AS window_spend
      FROM ludy_crm.sales_order so
      WHERE so.org_id = ${ctx.orgId}::uuid
        AND so.party_id = ANY(${clusterIds}::uuid[])
        AND so.status = 'confirmed'
        AND so.cancelled_at IS NULL
        AND so.currency = ${loyaltyConfig.currency}
    `.execute(ctx.trx);
    const spendRow = liveSpendRes.rows[0];
    const qualifyingSpend =
      loyaltyConfig.windowMode === 'rolling_12m'
        ? (spendRow?.window_spend ?? '0')
        : (spendRow?.ltv_total ?? '0');
    const manualTierCode =
      plRow?.manual_tier_id != null
        ? (loyaltyConfig.tiers.find((t) => t.id === plRow.manual_tier_id)?.code ?? null)
        : null;
    const progress = resolveLoyaltyTierProgress(loyaltyConfig.tiers, qualifyingSpend, manualTierCode);
    const tierPriceListId = progress.effectiveTier.priceListId;

    if (tierPriceListId) {
      const tierPl = await ctx.trx
        .selectFrom('ludy_crm.price_list')
        .select(['id', 'code', 'name', 'currency', 'default_discount_percent'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', tierPriceListId)
        .where('status', '=', 'active')
        .where('currency', '=', targetCurrency)
        .executeTakeFirst();

      if (tierPl) {
        const items = await loadPriceListItemsForResolver(ctx, tierPl.id);
        const defaultDiscountPercent = trimPriceDecimal(tierPl.default_discount_percent, 4);
        return {
          info: {
            source: 'loyalty_tier_price_list',
            priceListId: tierPl.id,
            priceListCode: tierPl.code,
            priceListName: tierPl.name,
            currency: tierPl.currency,
            defaultDiscountPercent,
            loyaltyTierCode: progress.effectiveTier.code,
            loyaltyTierName: progress.effectiveTier.name,
          },
          priceList: { id: tierPl.id, defaultDiscountPercent },
          items,
        };
      }
    }
  }

  return {
    info: DEFAULT_PRICE_LIST_INFO,
    priceList: null,
    items: [],
  };
}

/** Loads bounded active combo bundles in the requested currency for Dy quote/chat suggestion grounding. */
export async function loadActiveSuggestedBundlesInTrx(
  ctx: DbReader,
  currency: string,
  limit = 40,
): Promise<SuggestedBundle[]> {
  const targetCurrency = currency.trim().toUpperCase();
  const rows = await sql<{
    id: string;
    code: string;
    name: string;
    currency: string;
    pricing_mode: CrmItemBundlePricingMode;
    bundle_price: string | null;
    discount_percent: string | null;
    line_count: number;
    lines_subtotal: string;
  }>`
    SELECT
      b.id,
      b.code,
      b.name,
      b.currency,
      b.pricing_mode,
      b.bundle_price::text AS bundle_price,
      b.discount_percent::text AS discount_percent,
      pg_catalog.count(l.id)::int AS line_count,
      COALESCE(pg_catalog.sum(l.quantity * l.unit_price), 0)::text AS lines_subtotal
    FROM ludy_crm.item_bundle b
    JOIN ludy_crm.item_bundle_line l
      ON l.org_id = b.org_id AND l.bundle_id = b.id
    WHERE b.org_id = ${ctx.orgId}::uuid
      AND b.status = 'active'
      AND b.currency = ${targetCurrency}
    GROUP BY b.org_id, b.id
    ORDER BY pg_catalog.lower(b.name) ASC, b.id ASC
    LIMIT ${limit}
  `.execute(ctx.trx);

  const minorUnits = minorUnitsFor(targetCurrency);
  return rows.rows.map((r) => {
    let estimated: DecimalValue;
    if (r.pricing_mode === 'fixed_bundle_price' && r.bundle_price !== null) {
      estimated = money(r.bundle_price).toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
    } else if (r.pricing_mode === 'percent_discount' && r.discount_percent !== null) {
      const factor = new Decimal(100).minus(money(r.discount_percent)).div(100);
      estimated = money(r.lines_subtotal).times(factor).toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
    } else {
      estimated = money(r.lines_subtotal).toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
    }
    return {
      bundleId: r.id,
      code: r.code,
      name: r.name,
      currency: r.currency,
      pricingMode: r.pricing_mode,
      lineCount: r.line_count,
      estimatedTotal: trimPriceDecimal(estimated, minorUnits),
    };
  });
}

// ============================================================================
// Price List Row Mappers
// ============================================================================

interface PriceListSummaryRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  currency: string;
  default_discount_percent: string;
  status: CrmPriceListStatus;
  item_count: number;
  assigned_party_count: number;
  linked_tier_count: number;
  created_at: Date | string;
  updated_at: Date | string;
}

function toPriceListSummary(r: PriceListSummaryRow): PriceListSummary {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    description: r.description,
    currency: r.currency,
    defaultDiscountPercent: trimPriceDecimal(r.default_discount_percent, 4),
    status: r.status,
    itemCount: r.item_count,
    assignedPartyCount: r.assigned_party_count,
    linkedTierCount: r.linked_tier_count,
    createdAt: isoString(r.created_at),
    updatedAt: isoString(r.updated_at),
  };
}

function toPriceListItem(r: {
  id: string;
  price_list_id: string;
  target_kind: string;
  stock_item_id: string | null;
  quote_preset_id: string | null;
  item_key: string;
  item_label: string;
  unit: string | null;
  min_quantity: string;
  pricing_mode: string;
  fixed_unit_price: string | null;
  discount_percent: string | null;
  floor_unit_price: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}): PriceListItem {
  return {
    id: r.id,
    priceListId: r.price_list_id,
    targetKind: r.target_kind as CrmPriceListItemTargetKind,
    stockItemId: r.stock_item_id,
    quotePresetId: r.quote_preset_id,
    itemKey: r.item_key,
    itemLabel: r.item_label,
    unit: r.unit,
    minQuantity: trimPriceDecimal(r.min_quantity, 6),
    pricingMode: r.pricing_mode as CrmPriceListItemPricingMode,
    fixedUnitPrice: r.fixed_unit_price !== null ? trimPriceDecimal(r.fixed_unit_price, 8) : null,
    discountPercent: r.discount_percent !== null ? trimPriceDecimal(r.discount_percent, 4) : null,
    floorUnitPrice: r.floor_unit_price !== null ? trimPriceDecimal(r.floor_unit_price, 8) : null,
    createdAt: isoString(r.created_at),
    updatedAt: isoString(r.updated_at),
  };
}

async function loadPriceListSummaryById(ctx: DbReader, priceListId: string): Promise<PriceListSummary | null> {
  const res = await sql<PriceListSummaryRow>`
    SELECT
      pl.id,
      pl.code,
      pl.name,
      pl.description,
      pl.currency,
      pl.default_discount_percent::text AS default_discount_percent,
      pl.status,
      (SELECT pg_catalog.count(*)::int FROM ludy_crm.price_list_item pli WHERE pli.org_id = pl.org_id AND pli.price_list_id = pl.id) AS item_count,
      (SELECT pg_catalog.count(*)::int FROM ludy_crm.party_profile pp WHERE pp.org_id = pl.org_id AND pp.price_list_id = pl.id) AS assigned_party_count,
      (SELECT pg_catalog.count(*)::int FROM ludy_crm.loyalty_tier lt WHERE lt.org_id = pl.org_id AND lt.price_list_id = pl.id) AS linked_tier_count,
      pl.created_at,
      pl.updated_at
    FROM ludy_crm.price_list pl
    WHERE pl.org_id = ${ctx.orgId}::uuid
      AND pl.id = ${priceListId}::uuid
    LIMIT 1
  `.execute(ctx.trx);
  const row = res.rows[0];
  return row ? toPriceListSummary(row) : null;
}

// ============================================================================
// Price List Queries & Commands
// ============================================================================

export const priceListList = defineQuery({
  name: 'crm.price_list.list',
  input: zPriceListListQuery,
  access: ALL,
  handler: async (ctx, input): Promise<PriceListListResult> => {
    const limit = input.limit ?? 50;
    const offset = input.offset ?? 0;
    const searchPattern = input.search?.trim() ? `%${input.search.trim()}%` : null;
    const status = input.status ?? null;
    const currency = input.currency?.trim().toUpperCase() ?? null;

    const [rowsRes, countRes] = await Promise.all([
      sql<PriceListSummaryRow>`
        SELECT
          pl.id,
          pl.code,
          pl.name,
          pl.description,
          pl.currency,
          pl.default_discount_percent::text AS default_discount_percent,
          pl.status,
          (SELECT pg_catalog.count(*)::int FROM ludy_crm.price_list_item pli WHERE pli.org_id = pl.org_id AND pli.price_list_id = pl.id) AS item_count,
          (SELECT pg_catalog.count(*)::int FROM ludy_crm.party_profile pp WHERE pp.org_id = pl.org_id AND pp.price_list_id = pl.id) AS assigned_party_count,
          (SELECT pg_catalog.count(*)::int FROM ludy_crm.loyalty_tier lt WHERE lt.org_id = pl.org_id AND lt.price_list_id = pl.id) AS linked_tier_count,
          pl.created_at,
          pl.updated_at
        FROM ludy_crm.price_list pl
        WHERE pl.org_id = ${ctx.orgId}::uuid
          AND (${status}::text IS NULL OR pl.status = ${status}::text)
          AND (${currency}::text IS NULL OR pl.currency = ${currency}::text)
          AND (${searchPattern}::text IS NULL OR pl.name ILIKE ${searchPattern}::text OR pl.code ILIKE ${searchPattern}::text)
        ORDER BY
          (CASE WHEN pl.status = 'active' THEN 0 ELSE 1 END) ASC,
          pg_catalog.lower(pl.name) ASC,
          pl.id ASC
        LIMIT ${limit}
        OFFSET ${offset}
      `.execute(ctx.trx),
      sql<{ total: number }>`
        SELECT pg_catalog.count(*)::int AS total
        FROM ludy_crm.price_list pl
        WHERE pl.org_id = ${ctx.orgId}::uuid
          AND (${status}::text IS NULL OR pl.status = ${status}::text)
          AND (${currency}::text IS NULL OR pl.currency = ${currency}::text)
          AND (${searchPattern}::text IS NULL OR pl.name ILIKE ${searchPattern}::text OR pl.code ILIKE ${searchPattern}::text)
      `.execute(ctx.trx),
    ]);

    return zPriceListListResult.parse({
      items: rowsRes.rows.map(toPriceListSummary),
      total: countRes.rows[0]?.total ?? 0,
    });
  },
});

export const priceListGet = defineQuery({
  name: 'crm.price_list.get',
  input: zPriceListRef,
  access: ALL,
  handler: async (ctx, input): Promise<PriceListDetail> => {
    const summary = await loadPriceListSummaryById(ctx, input.priceListId);
    if (!summary) {
      throw new DomainError('PRICE_LIST_NOT_FOUND', 404, 'Không tìm thấy bảng giá này');
    }
    const items = await ctx.trx
      .selectFrom('ludy_crm.price_list_item')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('price_list_id', '=', input.priceListId)
      .orderBy(sql`pg_catalog.lower(item_label)`, 'asc')
      .orderBy('min_quantity', 'asc')
      .orderBy('id', 'asc')
      .execute();

    return zPriceListDetail.parse({
      ...summary,
      items: items.map(toPriceListItem),
    });
  },
});

export const priceListCreate = defineCommand({
  name: 'crm.price_list.create',
  input: zPriceListCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<PriceListSummary> => {
    const userId = assertHumanManager(ctx.actor);
    const currency = (input.currency ?? (await loadOrgBaseCurrency(ctx))).trim().toUpperCase();
    const defaultDiscount = money(input.defaultDiscountPercent ?? '0').toFixed(4);
    const id = randomUUID();
    try {
      await ctx.trx
        .insertInto('ludy_crm.price_list')
        .values({
          org_id: ctx.orgId,
          id,
          code: input.code,
          name: input.name.trim(),
          description: input.description?.trim() || null,
          currency,
          default_discount_percent: defaultDiscount,
          status: 'active',
          created_by: userId,
          created_at: ctx.now,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .execute();
    } catch (err: unknown) {
      if (pgCode(err) === '23505') {
        throw new DomainError('PRICE_LIST_CODE_TAKEN', 409, 'Mã bảng giá này đã tồn tại trong tổ chức');
      }
      throw err;
    }
    const summary = await loadPriceListSummaryById(ctx, id);
    if (!summary) throw new DomainError('PRICE_LIST_NOT_FOUND', 404, 'Không tìm thấy bảng giá vừa tạo');
    ctx.audit({ priceListId: id, currency, status: 'active' });
    return zPriceListSummary.parse(summary);
  },
});

export const priceListUpdate = defineCommand({
  name: 'crm.price_list.update',
  input: zPriceListUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'crm.price_list', id: input.priceListId }),
  handler: async (ctx, input): Promise<PriceListSummary> => {
    const userId = assertHumanManager(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.price_list')
      .select(['id', 'code', 'currency', 'default_discount_percent'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.priceListId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('PRICE_LIST_NOT_FOUND', 404, 'Không tìm thấy bảng giá này');
    }
    const currency = (input.currency ?? existing.currency).trim().toUpperCase();
    if (currency !== existing.currency) {
      const pricedRuleRes = await sql<{ has_priced: boolean }>`
        SELECT EXISTS (
          SELECT 1
          FROM ludy_crm.price_list_item
          WHERE org_id = ${ctx.orgId}::uuid
            AND price_list_id = ${input.priceListId}::uuid
            AND (fixed_unit_price IS NOT NULL OR floor_unit_price IS NOT NULL)
        ) AS has_priced
      `.execute(ctx.trx);
      if (pricedRuleRes.rows[0]?.has_priced) {
        throw new DomainError(
          'PRICE_LIST_CURRENCY_LOCKED',
          409,
          'Không thể đổi tiền tệ khi bảng giá đang có quy tắc giá cố định hoặc giá sàn',
        );
      }
    }
    const defaultDiscount =
      input.defaultDiscountPercent !== undefined
        ? money(input.defaultDiscountPercent).toFixed(4)
        : existing.default_discount_percent;
    try {
      await ctx.trx
        .updateTable('ludy_crm.price_list')
        .set({
          code: input.code ?? existing.code,
          name: input.name.trim(),
          ...(input.description !== undefined ? { description: input.description?.trim() || null } : {}),
          currency,
          default_discount_percent: defaultDiscount,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.priceListId)
        .execute();
    } catch (err: unknown) {
      if (pgCode(err) === '23505') {
        throw new DomainError('PRICE_LIST_CODE_TAKEN', 409, 'Mã bảng giá này đã tồn tại trong tổ chức');
      }
      throw err;
    }
    const summary = await loadPriceListSummaryById(ctx, input.priceListId);
    if (!summary) throw new DomainError('PRICE_LIST_NOT_FOUND', 404, 'Không tìm thấy bảng giá này');
    ctx.audit({ priceListId: input.priceListId, currency });
    return zPriceListSummary.parse(summary);
  },
});

export const priceListSetStatus = defineCommand({
  name: 'crm.price_list.set_status',
  input: zPriceListSetStatus,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'crm.price_list', id: input.priceListId }),
  handler: async (ctx, input): Promise<PriceListSummary> => {
    const userId = assertHumanManager(ctx.actor);
    const updated = await ctx.trx
      .updateTable('ludy_crm.price_list')
      .set({
        status: input.status,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.priceListId)
      .returning(['id'])
      .executeTakeFirst();
    if (!updated) {
      throw new DomainError('PRICE_LIST_NOT_FOUND', 404, 'Không tìm thấy bảng giá này');
    }
    const summary = await loadPriceListSummaryById(ctx, input.priceListId);
    if (!summary) throw new DomainError('PRICE_LIST_NOT_FOUND', 404, 'Không tìm thấy bảng giá này');
    ctx.audit({ priceListId: input.priceListId, status: input.status });
    return zPriceListSummary.parse(summary);
  },
});

export const priceListItemUpsert = defineCommand({
  name: 'crm.price_list_item.upsert',
  input: zPriceListItemUpsert,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'crm.price_list', id: input.priceListId }),
  handler: async (ctx, input): Promise<PriceListItem> => {
    const userId = assertHumanManager(ctx.actor);
    const listRow = await ctx.trx
      .selectFrom('ludy_crm.price_list')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.priceListId)
      .forUpdate()
      .executeTakeFirst();
    if (!listRow) {
      throw new DomainError('PRICE_LIST_NOT_FOUND', 404, 'Không tìm thấy bảng giá này');
    }

    const stockItemId = input.targetKind === 'stock_item' ? (input.stockItemId ?? null) : null;
    const quotePresetId = input.targetKind === 'quote_preset' ? (input.quotePresetId ?? null) : null;
    if (quotePresetId) {
      const preset = await ctx.trx
        .selectFrom('ludy_crm.quote_preset')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', quotePresetId)
        .executeTakeFirst();
      if (!preset) {
        throw new DomainError('QUOTE_PRESET_NOT_FOUND', 404, 'Không tìm thấy mẫu hạng mục báo giá này');
      }
    }

    const itemKey = deriveItemKey(input.targetKind, stockItemId, quotePresetId, input.itemLabel);
    const minQuantity = money(input.minQuantity ?? '1').toFixed(6);
    const fixedUnitPrice =
      input.pricingMode === 'fixed' && input.fixedUnitPrice != null
        ? money(input.fixedUnitPrice).toFixed(8)
        : null;
    const discountPercent =
      input.pricingMode === 'percent_discount' && input.discountPercent != null
        ? money(input.discountPercent).toFixed(4)
        : null;
    const floorUnitPrice =
      input.floorUnitPrice != null ? money(input.floorUnitPrice).toFixed(8) : null;
    const unit = input.unit?.trim() || null;

    if (input.itemId) {
      try {
        const updated = await ctx.trx
          .updateTable('ludy_crm.price_list_item')
          .set({
            target_kind: input.targetKind,
            stock_item_id: stockItemId,
            quote_preset_id: quotePresetId,
            item_key: itemKey,
            item_label: input.itemLabel.trim(),
            unit,
            min_quantity: minQuantity,
            pricing_mode: input.pricingMode,
            fixed_unit_price: fixedUnitPrice,
            discount_percent: discountPercent,
            floor_unit_price: floorUnitPrice,
            updated_by: userId,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('price_list_id', '=', input.priceListId)
          .where('id', '=', input.itemId)
          .returningAll()
          .executeTakeFirst();
        if (!updated) {
          throw new DomainError('PRICE_LIST_ITEM_NOT_FOUND', 404, 'Không tìm thấy dòng quy tắc giá này');
        }
        ctx.audit({
          priceListId: input.priceListId,
          itemId: updated.id,
          targetKind: input.targetKind,
          pricingMode: input.pricingMode,
        });
        return zPriceListItem.parse(toPriceListItem(updated));
      } catch (err: unknown) {
        if (pgCode(err) === '23505') {
          throw new DomainError('PRICE_LIST_ITEM_CONFLICT', 409, 'Đã có quy tắc giá trùng hạng mục và số lượng tối thiểu trong bảng giá này');
        }
        throw err;
      }
    }

    const countRes = await sql<{ n: number }>`
      SELECT pg_catalog.count(*)::int AS n
      FROM ludy_crm.price_list_item
      WHERE org_id = ${ctx.orgId}::uuid AND price_list_id = ${input.priceListId}::uuid
    `.execute(ctx.trx);
    const existingDuplicate = await ctx.trx
      .selectFrom('ludy_crm.price_list_item')
      .select(['id', 'unit'])
      .where('org_id', '=', ctx.orgId)
      .where('price_list_id', '=', input.priceListId)
      .where('target_kind', '=', input.targetKind)
      .where('item_key', '=', itemKey)
      .where('min_quantity', '=', minQuantity)
      .executeTakeFirst();

    if (existingDuplicate && normalizeUnitKey(existingDuplicate.unit) !== normalizeUnitKey(unit)) {
      throw new DomainError(
        'PRICE_LIST_ITEM_CONFLICT',
        409,
        'Đã có quy tắc giá cùng hạng mục và mốc số lượng với đơn vị tính khác trong bảng giá này',
      );
    }

    if (!existingDuplicate && (countRes.rows[0]?.n ?? 0) >= CRM_PRICE_LIST_ITEMS_MAX) {
      throw new DomainError(
        'PRICE_LIST_ITEMS_LIMIT',
        422,
        `Mỗi bảng giá hỗ trợ tối đa ${CRM_PRICE_LIST_ITEMS_MAX} quy tắc mặt hàng`,
      );
    }

    const row = await ctx.trx
      .insertInto('ludy_crm.price_list_item')
      .values({
        org_id: ctx.orgId,
        id: existingDuplicate?.id ?? randomUUID(),
        price_list_id: input.priceListId,
        target_kind: input.targetKind,
        stock_item_id: stockItemId,
        quote_preset_id: quotePresetId,
        item_key: itemKey,
        item_label: input.itemLabel.trim(),
        unit,
        min_quantity: minQuantity,
        pricing_mode: input.pricingMode,
        fixed_unit_price: fixedUnitPrice,
        discount_percent: discountPercent,
        floor_unit_price: floorUnitPrice,
        created_by: userId,
        created_at: ctx.now,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'price_list_id', 'target_kind', 'item_key', 'min_quantity']).doUpdateSet({
          item_label: input.itemLabel.trim(),
          unit,
          pricing_mode: input.pricingMode,
          fixed_unit_price: fixedUnitPrice,
          discount_percent: discountPercent,
          floor_unit_price: floorUnitPrice,
          updated_by: userId,
          updated_at: ctx.now,
        }),
      )
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      priceListId: input.priceListId,
      itemId: row.id,
      targetKind: input.targetKind,
      pricingMode: input.pricingMode,
    });
    return zPriceListItem.parse(toPriceListItem(row));
  },
});

export const priceListItemDelete = defineCommand({
  name: 'crm.price_list_item.delete',
  input: zPriceListItemDelete,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'crm.price_list', id: input.priceListId }),
  handler: async (ctx, input): Promise<{ deleted: boolean }> => {
    assertHumanManager(ctx.actor);
    const deleted = await ctx.trx
      .deleteFrom('ludy_crm.price_list_item')
      .where('org_id', '=', ctx.orgId)
      .where('price_list_id', '=', input.priceListId)
      .where('id', '=', input.itemId)
      .returning(['id'])
      .executeTakeFirst();
    if (!deleted) {
      throw new DomainError('PRICE_LIST_ITEM_NOT_FOUND', 404, 'Không tìm thấy dòng quy tắc giá này');
    }
    ctx.audit({ priceListId: input.priceListId, itemId: input.itemId });
    return { deleted: true };
  },
});

export const partyPriceListSet = defineCommand({
  name: 'crm.party.price_list_set',
  input: zPartyPriceListSet,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'crm.party_profile', id: input.partyId }),
  handler: async (ctx, input): Promise<PartyPriceListSetResult> => {
    const userId = assertHumanManager(ctx.actor);
    // Discover canonical ID unlocked, then lock both party rows in ascending UUID order (matching mark_duplicate
    // and recomputePartyLoyaltyInTrx) so concurrent merges and price-list assignments never deadlock.
    const probe = await sql<{ duplicate_of: string | null }>`
      SELECT p.duplicate_of
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.id = ${input.partyId}::uuid
    `.execute(ctx.trx);
    const probeRow = probe.rows[0];
    if (!probeRow) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hoặc công ty này');
    }
    const candidateCanonical = probeRow.duplicate_of ?? input.partyId;
    const idsToLock =
      candidateCanonical === input.partyId ? [input.partyId] : [input.partyId, candidateCanonical].sort();
    const locked = await sql<{ id: string; duplicate_of: string | null; erased_at: Date | null }>`
      SELECT p.id, p.duplicate_of, p.erased_at
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.id = ANY(${idsToLock}::uuid[])
      ORDER BY p.id
      FOR SHARE
    `.execute(ctx.trx);
    const targetRow = locked.rows.find((r) => r.id === input.partyId);
    if (!targetRow || targetRow.erased_at !== null) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hoặc công ty này');
    }
    const canonicalId = targetRow.duplicate_of ?? targetRow.id;
    let keeperRow = locked.rows.find((r) => r.id === canonicalId);
    if (!keeperRow) {
      // A concurrent merge changed duplicate_of between probe and lock; verify the new keeper.
      const recheck = await sql<{ id: string; erased_at: Date | null }>`
        SELECT p.id, p.erased_at
        FROM ludy_kernel.party p
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND p.id = ${canonicalId}::uuid
        FOR SHARE
      `.execute(ctx.trx);
      const rk = recheck.rows[0];
      if (!rk || rk.erased_at !== null) {
        throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hoặc công ty này');
      }
      keeperRow = { id: rk.id, duplicate_of: null, erased_at: rk.erased_at };
    }
    if (keeperRow.erased_at !== null) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hoặc công ty này');
    }

    let priceListName: string | null = null;
    if (input.priceListId !== null) {
      const pl = await ctx.trx
        .selectFrom('ludy_crm.price_list')
        .select(['id', 'name', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.priceListId)
        .executeTakeFirst();
      if (!pl) {
        throw new DomainError('PRICE_LIST_NOT_FOUND', 404, 'Không tìm thấy bảng giá đã chọn');
      }
      if (pl.status !== 'active') {
        throw new DomainError('PRICE_LIST_ARCHIVED', 422, 'Bảng giá đã lưu trữ không thể gán cho khách hàng');
      }
      priceListName = pl.name;
    }

    await sql`
      INSERT INTO ludy_crm.party_profile (
        org_id, party_id, lifecycle_stage, price_list_id, updated_by, created_at, updated_at
      )
      VALUES (
        ${ctx.orgId}::uuid,
        ${canonicalId}::uuid,
        'lead',
        ${input.priceListId}::uuid,
        ${userId}::uuid,
        ${ctx.now},
        ${ctx.now}
      )
      ON CONFLICT (org_id, party_id) DO UPDATE SET
        price_list_id = EXCLUDED.price_list_id,
        updated_by = EXCLUDED.updated_by,
        updated_at = EXCLUDED.updated_at
    `.execute(ctx.trx);

    ctx.audit({ partyId: canonicalId, priceListId: input.priceListId });
    return zPartyPriceListSetResult.parse({
      partyId: canonicalId,
      priceListId: input.priceListId,
      priceListName,
    });
  },
});

export const priceListResolveForParty = defineQuery({
  name: 'crm.price_list.resolve_for_party',
  input: zPriceListResolveForPartyInput,
  access: ALL,
  handler: async (ctx, input): Promise<PriceListResolveForPartyResult> => {
    const currency = (input.currency ?? (await loadOrgBaseCurrency(ctx))).trim().toUpperCase();
    const resolvedParty = await resolvePartyPriceListInTrx(ctx, input.partyId, currency);
    const minorUnits = minorUnitsFor(currency);
    const resolvedLines = (input.lines ?? []).map((line) =>
      resolveCustomerUnitPrice({
        priceList: resolvedParty.priceList,
        items: resolvedParty.items,
        line,
        minorUnits,
      }),
    );

    return zPriceListResolveForPartyResult.parse({
      partyId: input.partyId,
      currency,
      activePriceList: resolvedParty.info,
      resolvedLines,
    });
  },
});

// ============================================================================
// Combo Bundle Row Mappers, Queries & Commands
// ============================================================================

interface BundleSummaryRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  currency: string;
  pricing_mode: CrmItemBundlePricingMode;
  bundle_price: string | null;
  discount_percent: string | null;
  status: CrmItemBundleStatus;
  line_count: number;
  lines_subtotal: string;
  created_at: Date | string;
  updated_at: Date | string;
}

function toBundleSummary(r: BundleSummaryRow): ItemBundleSummary {
  const minorUnits = minorUnitsFor(r.currency);
  let computedTotal: DecimalValue;
  if (r.pricing_mode === 'fixed_bundle_price' && r.bundle_price !== null) {
    computedTotal = money(r.bundle_price).toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
  } else if (r.pricing_mode === 'percent_discount' && r.discount_percent !== null) {
    const factor = new Decimal(100).minus(money(r.discount_percent)).div(100);
    computedTotal = money(r.lines_subtotal).times(factor).toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
  } else {
    computedTotal = money(r.lines_subtotal).toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
  }
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    description: r.description,
    currency: r.currency,
    pricingMode: r.pricing_mode,
    bundlePrice: r.bundle_price !== null ? trimPriceDecimal(r.bundle_price, 8) : null,
    discountPercent: r.discount_percent !== null ? trimPriceDecimal(r.discount_percent, 4) : null,
    status: r.status,
    lineCount: r.line_count,
    computedTotal: trimPriceDecimal(computedTotal, minorUnits),
    createdAt: isoString(r.created_at),
    updatedAt: isoString(r.updated_at),
  };
}

async function loadBundleSummaryById(ctx: DbReader, bundleId: string): Promise<ItemBundleSummary | null> {
  const res = await sql<BundleSummaryRow>`
    SELECT
      b.id,
      b.code,
      b.name,
      b.description,
      b.currency,
      b.pricing_mode,
      b.bundle_price::text AS bundle_price,
      b.discount_percent::text AS discount_percent,
      b.status,
      (SELECT pg_catalog.count(*)::int FROM ludy_crm.item_bundle_line l WHERE l.org_id = b.org_id AND l.bundle_id = b.id) AS line_count,
      COALESCE((SELECT pg_catalog.sum(l.quantity * l.unit_price) FROM ludy_crm.item_bundle_line l WHERE l.org_id = b.org_id AND l.bundle_id = b.id), 0)::text AS lines_subtotal,
      b.created_at,
      b.updated_at
    FROM ludy_crm.item_bundle b
    WHERE b.org_id = ${ctx.orgId}::uuid
      AND b.id = ${bundleId}::uuid
    LIMIT 1
  `.execute(ctx.trx);
  const row = res.rows[0];
  return row ? toBundleSummary(row) : null;
}

async function loadBundleLines(ctx: DbReader, bundleId: string): Promise<ItemBundleLine[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_crm.item_bundle_line')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('bundle_id', '=', bundleId)
    .orderBy('line_no', 'asc')
    .execute();
  return rows.map((r) => ({
    id: r.id,
    lineNo: r.line_no,
    stockItemId: r.stock_item_id,
    quotePresetId: r.quote_preset_id,
    description: r.description,
    unit: r.unit,
    quantity: trimPriceDecimal(r.quantity, 6),
    unitPrice: trimPriceDecimal(r.unit_price, 8),
    vatRate: r.vat_rate,
  }));
}

async function resolveDefaultVatRate(ctx: DbReader): Promise<string> {
  const [quoteSetting, tenant] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_crm.quote_setting')
      .select(['default_vat'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
  ]);
  return quoteSetting?.default_vat ?? (tenant?.localization_pack === 'global' ? '0%' : QUOTE_DEFAULT_VAT);
}

async function validateAndNormalizeBundleLines(
  ctx: DbReader,
  lines: readonly ItemBundleLineInput[],
  defaultVat: string,
): Promise<Array<{
  lineNo: number;
  stockItemId: string | null;
  quotePresetId: string | null;
  description: string;
  unit: string | null;
  quantity: string;
  unitPrice: string;
  vatRate: string;
}>> {
  const presetIds = [...new Set(lines.map((l) => l.quotePresetId).filter((v): v is string => Boolean(v)))];
  if (presetIds.length > 0) {
    const ownedPresets = await ctx.trx
      .selectFrom('ludy_crm.quote_preset')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', presetIds)
      .execute();
    if (ownedPresets.length !== presetIds.length) {
      throw new DomainError('QUOTE_PRESET_NOT_FOUND', 404, 'Không tìm thấy mẫu hạng mục báo giá trong gói combo');
    }
  }

  return lines.map((line, index) => {
    const rawVat = line.vatRate?.trim() || defaultVat;
    const normalizedVat = normalizeVatRate(rawVat);
    if (!normalizedVat) {
      throw new DomainError('VALIDATION', 422, `Thuế suất VAT không hợp lệ ở dòng ${index + 1}`);
    }
    return {
      lineNo: index + 1,
      stockItemId: line.stockItemId ?? null,
      quotePresetId: line.quotePresetId ?? null,
      description: line.description.trim(),
      unit: line.unit?.trim() || null,
      quantity: money(line.quantity).toFixed(6),
      unitPrice: money(line.unitPrice).toFixed(8),
      vatRate: normalizedVat,
    };
  });
}

export const itemBundleList = defineQuery({
  name: 'crm.item_bundle.list',
  input: zItemBundleListQuery,
  access: ALL,
  handler: async (ctx, input): Promise<ItemBundleListResult> => {
    const limit = input.limit ?? 50;
    const offset = input.offset ?? 0;
    const searchPattern = input.search?.trim() ? `%${input.search.trim()}%` : null;
    const status = input.status ?? null;
    const currency = input.currency?.trim().toUpperCase() ?? null;

    const [rowsRes, countRes] = await Promise.all([
      sql<BundleSummaryRow>`
        SELECT
          b.id,
          b.code,
          b.name,
          b.description,
          b.currency,
          b.pricing_mode,
          b.bundle_price::text AS bundle_price,
          b.discount_percent::text AS discount_percent,
          b.status,
          (SELECT pg_catalog.count(*)::int FROM ludy_crm.item_bundle_line l WHERE l.org_id = b.org_id AND l.bundle_id = b.id) AS line_count,
          COALESCE((SELECT pg_catalog.sum(l.quantity * l.unit_price) FROM ludy_crm.item_bundle_line l WHERE l.org_id = b.org_id AND l.bundle_id = b.id), 0)::text AS lines_subtotal,
          b.created_at,
          b.updated_at
        FROM ludy_crm.item_bundle b
        WHERE b.org_id = ${ctx.orgId}::uuid
          AND (${status}::text IS NULL OR b.status = ${status}::text)
          AND (${currency}::text IS NULL OR b.currency = ${currency}::text)
          AND (${searchPattern}::text IS NULL OR b.name ILIKE ${searchPattern}::text OR b.code ILIKE ${searchPattern}::text)
        ORDER BY
          (CASE WHEN b.status = 'active' THEN 0 ELSE 1 END) ASC,
          pg_catalog.lower(b.name) ASC,
          b.id ASC
        LIMIT ${limit}
        OFFSET ${offset}
      `.execute(ctx.trx),
      sql<{ total: number }>`
        SELECT pg_catalog.count(*)::int AS total
        FROM ludy_crm.item_bundle b
        WHERE b.org_id = ${ctx.orgId}::uuid
          AND (${status}::text IS NULL OR b.status = ${status}::text)
          AND (${currency}::text IS NULL OR b.currency = ${currency}::text)
          AND (${searchPattern}::text IS NULL OR b.name ILIKE ${searchPattern}::text OR b.code ILIKE ${searchPattern}::text)
      `.execute(ctx.trx),
    ]);

    return zItemBundleListResult.parse({
      items: rowsRes.rows.map(toBundleSummary),
      total: countRes.rows[0]?.total ?? 0,
    });
  },
});

export const itemBundleGet = defineQuery({
  name: 'crm.item_bundle.get',
  input: zItemBundleRef,
  access: ALL,
  handler: async (ctx, input): Promise<ItemBundleDetail> => {
    const summary = await loadBundleSummaryById(ctx, input.bundleId);
    if (!summary) {
      throw new DomainError('ITEM_BUNDLE_NOT_FOUND', 404, 'Không tìm thấy gói combo này');
    }
    const lines = await loadBundleLines(ctx, input.bundleId);
    return zItemBundleDetail.parse({ ...summary, lines });
  },
});

export const itemBundleCreate = defineCommand({
  name: 'crm.item_bundle.create',
  input: zItemBundleCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<ItemBundleDetail> => {
    const userId = assertHumanManager(ctx.actor);
    const [orgCurrency, defaultVat] = await Promise.all([loadOrgBaseCurrency(ctx), resolveDefaultVatRate(ctx)]);
    const currency = (input.currency ?? orgCurrency).trim().toUpperCase();
    const normalizedLines = await validateAndNormalizeBundleLines(ctx, input.lines, defaultVat);

    const id = randomUUID();
    const bundlePrice =
      input.pricingMode === 'fixed_bundle_price' && input.bundlePrice != null
        ? money(input.bundlePrice).toFixed(8)
        : null;
    const discountPercent =
      input.pricingMode === 'percent_discount' && input.discountPercent != null
        ? money(input.discountPercent).toFixed(4)
        : null;

    try {
      await ctx.trx
        .insertInto('ludy_crm.item_bundle')
        .values({
          org_id: ctx.orgId,
          id,
          code: input.code,
          name: input.name.trim(),
          description: input.description?.trim() || null,
          currency,
          pricing_mode: input.pricingMode,
          bundle_price: bundlePrice,
          discount_percent: discountPercent,
          status: 'active',
          created_by: userId,
          created_at: ctx.now,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .execute();
    } catch (err: unknown) {
      if (pgCode(err) === '23505') {
        throw new DomainError('ITEM_BUNDLE_CODE_TAKEN', 409, 'Mã gói combo này đã tồn tại trong tổ chức');
      }
      throw err;
    }

    await ctx.trx
      .insertInto('ludy_crm.item_bundle_line')
      .values(
        normalizedLines.map((line) => ({
          org_id: ctx.orgId,
          id: randomUUID(),
          bundle_id: id,
          line_no: line.lineNo,
          stock_item_id: line.stockItemId,
          quote_preset_id: line.quotePresetId,
          description: line.description,
          unit: line.unit,
          quantity: line.quantity,
          unit_price: line.unitPrice,
          vat_rate: line.vatRate,
          created_at: ctx.now,
          updated_at: ctx.now,
        })),
      )
      .execute();

    const [summary, lines] = await Promise.all([loadBundleSummaryById(ctx, id), loadBundleLines(ctx, id)]);
    if (!summary) throw new DomainError('ITEM_BUNDLE_NOT_FOUND', 404, 'Không tìm thấy gói combo vừa tạo');
    ctx.audit({ bundleId: id, currency, pricingMode: input.pricingMode, lineCount: lines.length });
    return zItemBundleDetail.parse({ ...summary, lines });
  },
});

export const itemBundleUpdate = defineCommand({
  name: 'crm.item_bundle.update',
  input: zItemBundleUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'crm.item_bundle', id: input.bundleId }),
  handler: async (ctx, input): Promise<ItemBundleDetail> => {
    const userId = assertHumanManager(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.item_bundle')
      .select(['id', 'code', 'currency'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.bundleId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('ITEM_BUNDLE_NOT_FOUND', 404, 'Không tìm thấy gói combo này');
    }

    const defaultVat = await resolveDefaultVatRate(ctx);
    const currency = (input.currency ?? existing.currency).trim().toUpperCase();
    const normalizedLines = await validateAndNormalizeBundleLines(ctx, input.lines, defaultVat);

    const bundlePrice =
      input.pricingMode === 'fixed_bundle_price' && input.bundlePrice != null
        ? money(input.bundlePrice).toFixed(8)
        : null;
    const discountPercent =
      input.pricingMode === 'percent_discount' && input.discountPercent != null
        ? money(input.discountPercent).toFixed(4)
        : null;

    try {
      await ctx.trx
        .updateTable('ludy_crm.item_bundle')
        .set({
          code: input.code ?? existing.code,
          name: input.name.trim(),
          ...(input.description !== undefined ? { description: input.description?.trim() || null } : {}),
          currency,
          pricing_mode: input.pricingMode,
          bundle_price: bundlePrice,
          discount_percent: discountPercent,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.bundleId)
        .execute();
    } catch (err: unknown) {
      if (pgCode(err) === '23505') {
        throw new DomainError('ITEM_BUNDLE_CODE_TAKEN', 409, 'Mã gói combo này đã tồn tại trong tổ chức');
      }
      throw err;
    }

    await ctx.trx
      .deleteFrom('ludy_crm.item_bundle_line')
      .where('org_id', '=', ctx.orgId)
      .where('bundle_id', '=', input.bundleId)
      .execute();

    await ctx.trx
      .insertInto('ludy_crm.item_bundle_line')
      .values(
        normalizedLines.map((line) => ({
          org_id: ctx.orgId,
          id: randomUUID(),
          bundle_id: input.bundleId,
          line_no: line.lineNo,
          stock_item_id: line.stockItemId,
          quote_preset_id: line.quotePresetId,
          description: line.description,
          unit: line.unit,
          quantity: line.quantity,
          unit_price: line.unitPrice,
          vat_rate: line.vatRate,
          created_at: ctx.now,
          updated_at: ctx.now,
        })),
      )
      .execute();

    const [summary, lines] = await Promise.all([
      loadBundleSummaryById(ctx, input.bundleId),
      loadBundleLines(ctx, input.bundleId),
    ]);
    if (!summary) throw new DomainError('ITEM_BUNDLE_NOT_FOUND', 404, 'Không tìm thấy gói combo này');
    ctx.audit({ bundleId: input.bundleId, currency, pricingMode: input.pricingMode, lineCount: lines.length });
    return zItemBundleDetail.parse({ ...summary, lines });
  },
});

export const itemBundleSetStatus = defineCommand({
  name: 'crm.item_bundle.set_status',
  input: zItemBundleSetStatus,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'crm.item_bundle', id: input.bundleId }),
  handler: async (ctx, input): Promise<ItemBundleSummary> => {
    const userId = assertHumanManager(ctx.actor);
    const updated = await ctx.trx
      .updateTable('ludy_crm.item_bundle')
      .set({
        status: input.status,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.bundleId)
      .returning(['id'])
      .executeTakeFirst();
    if (!updated) {
      throw new DomainError('ITEM_BUNDLE_NOT_FOUND', 404, 'Không tìm thấy gói combo này');
    }
    const summary = await loadBundleSummaryById(ctx, input.bundleId);
    if (!summary) throw new DomainError('ITEM_BUNDLE_NOT_FOUND', 404, 'Không tìm thấy gói combo này');
    ctx.audit({ bundleId: input.bundleId, status: input.status });
    return zItemBundleSummary.parse(summary);
  },
});

export const itemBundleExpand = defineQuery({
  name: 'crm.item_bundle.expand',
  input: zItemBundleExpandInput,
  access: ALL,
  handler: async (ctx, input): Promise<ItemBundleExpandResult> => {
    const bundle = await ctx.trx
      .selectFrom('ludy_crm.item_bundle')
      .select(['id', 'code', 'name', 'currency', 'pricing_mode', 'bundle_price', 'discount_percent', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.bundleId)
      .executeTakeFirst();
    if (!bundle) {
      throw new DomainError('ITEM_BUNDLE_NOT_FOUND', 404, 'Không tìm thấy gói combo này');
    }
    if (bundle.status !== 'active') {
      throw new DomainError('ITEM_BUNDLE_ARCHIVED', 422, 'Gói combo đã lưu trữ không thể chèn vào báo giá hoặc đơn hàng');
    }
    const targetCurrency = input.currency?.trim().toUpperCase() ?? bundle.currency;
    if (targetCurrency !== bundle.currency) {
      throw new DomainError(
        'ITEM_BUNDLE_CURRENCY_MISMATCH',
        422,
        `Gói combo này dùng tiền tệ ${bundle.currency}, không khớp với ${targetCurrency}`,
      );
    }

    const lines = await loadBundleLines(ctx, bundle.id);
    if (lines.length === 0) {
      throw new DomainError('VALIDATION', 422, 'Gói combo chưa có dòng hàng hóa nào');
    }

    let partyPriceList: LoadedPartyPriceList | null = null;
    if (input.partyId) {
      partyPriceList = await resolvePartyPriceListInTrx(ctx, input.partyId, bundle.currency);
    }

    const expanded = expandItemBundleLines({
      pricingMode: bundle.pricing_mode as CrmItemBundlePricingMode,
      bundlePrice: bundle.bundle_price !== null ? trimPriceDecimal(bundle.bundle_price, 8) : null,
      discountPercent: bundle.discount_percent !== null ? trimPriceDecimal(bundle.discount_percent, 4) : null,
      currency: bundle.currency,
      lines,
      multiplier: input.multiplier ?? '1',
      priceList: partyPriceList?.priceList ?? null,
      priceListItems: partyPriceList?.items ?? [],
    });

    return zItemBundleExpandResult.parse({
      bundleId: bundle.id,
      bundleCode: bundle.code,
      bundleName: bundle.name,
      currency: bundle.currency,
      pricingMode: bundle.pricing_mode,
      activePriceList: partyPriceList ? partyPriceList.info : null,
      subtotal: expanded.subtotal,
      vatAmount: expanded.vatAmount,
      total: expanded.total,
      lines: expanded.lines,
    });
  },
});

export const priceListCommands = [
  priceListCreate,
  priceListUpdate,
  priceListSetStatus,
  priceListItemUpsert,
  priceListItemDelete,
  partyPriceListSet,
  itemBundleCreate,
  itemBundleUpdate,
  itemBundleSetStatus,
];

export const priceListQueries = [
  priceListList,
  priceListGet,
  priceListResolveForParty,
  itemBundleList,
  itemBundleGet,
  itemBundleExpand,
];
