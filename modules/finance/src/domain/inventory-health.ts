// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain engine for Inventory Capital Health (Wave 8C-1, issue #11094):
// 60/90/180d+ slow-moving & dead stock aging, negative-stock & unclosed COGS (TK 632) health,
// GL TK 152/153/155/156 vs sub-ledger tie-out, and TT 48/2019/TT-BTC Art. 4 TK 2294 provision hint.
// Zero DB/IO dependencies; all monetary, quantity, ratio, and share arithmetic uses decimal.js (@ludy/l10n-vn).
import {
  INVENTORY_HEALTH_NEGATIVE_MAX,
  INVENTORY_HEALTH_SLOW_DEAD_MAX,
  INVENTORY_HEALTH_UNPRICED_MAX,
  INVENTORY_PROVISION_LEGAL_CITATION_ID,
  inventoryProvisionKey,
  type AccountingRegime,
  type FinanceInventoryHealthOut,
  type InventoryAgingBucketKey,
  type InventoryAgingBucketSummaryOut,
  type InventoryCogsHealthStatus,
  type InventoryNegativeStockSkuRowOut,
  type InventoryProvisionContraAccount,
  type InventoryProvisionExpenseAccount,
  type InventorySlowDeadBucketKey,
  type InventorySlowDeadSkuRowOut,
  type InventoryUnpricedSkuRowOut,
  type StockCostingMethod,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { accountFor, isInternationalRegime } from './account-map.ts';
import { canonical, checkAmount, minorUnitStep, minorUnits } from './money.ts';
import { monthEnd } from './stock-close.ts';
import { previousMonth } from './stock-cost.ts';

export const INVENTORY_HEALTH_MONEY_SCALE = 4;
export const INVENTORY_HEALTH_UNIT_COST_SCALE = 6;
export const INVENTORY_HEALTH_QTY_SCALE = 6;
export const INVENTORY_GL_SUBLEDGER_TOLERANCE_VND = '1';
export const INVENTORY_AGING_SLOW_DAYS = 60;
export const INVENTORY_AGING_STAGNANT_DAYS = 90;
export const INVENTORY_AGING_DEAD_DAYS = 180;

type Dec = InstanceType<typeof Decimal>;

const ZERO: Dec = money('0');
const HUNDRED: Dec = money('100');
const DAY_MS = 86_400_000;

export interface InventoryHealthSkuInput {
  readonly itemId: string;
  readonly code: string;
  readonly name: string;
  readonly unit: string;
  readonly stockAccount: string;
  readonly active: boolean;
  readonly closingQuantity: string;
  readonly closingValue: string;
  readonly outQuantity: string;
  readonly unitCost: string | null;
  readonly unpricedMove: boolean;
  readonly lastOutDate: string | null;
  readonly lastInDate: string | null;
  /**
   * Optional start date of the current on-hand stock cycle: oldest remaining positive FIFO
   * layer date (under FIFO) or latest non-reversal receipt bringing running stock from <= 0
   * to > 0. Prevents freshly restocked SKUs after a prior stockout from inheriting a stale
   * pre-stockout `lastOutDate` as `dead_180_plus`.
   */
  readonly currentStockAgeDate?: string | null | undefined;
  readonly lastReceiptUnitCost: string | null;
}

export interface InventoryHealthAccountMap {
  readonly rawMaterials: string;
  readonly toolsOrWip: string;
  readonly finishedGoods: string;
  readonly merchandise: string;
  readonly provision: InventoryProvisionContraAccount;
  /**
   * Dedicated inventory-shortage suspense account (`1381` under Vietnam TT133/TT99).
   * International 4-digit COA maps shortages into general Other Receivables (`1120`), which also holds
   * unrelated debtors, deposits, and cash shortages whose manual resolutions cannot be attributed back
   * to stock counts; `null` prevents unrelated `1120` receivables from falsely blocking provision drafts.
   */
  readonly shortage: string | null;
  readonly cogs: InventoryProvisionExpenseAccount;
  readonly pnlSummary: string;
}

/**
 * Resolves the canonical inventory GL, provision, shortage, COGS, and P&L summary account codes
 * for the active accounting regime:
 * - Vietnam TT133/TT99: 152/153/155/156, provision 2294, shortage 1381, COGS 632, P&L summary 911
 * - Global (US GAAP, UK GAAP, IFRS for SMEs): 1210/1220/1230/1200, provision 1290, shortage null, COGS 5000, P&L summary 8900
 */
export function inventoryHealthAccountsFor(regime: AccountingRegime): InventoryHealthAccountMap {
  if (isInternationalRegime(regime)) {
    return {
      rawMaterials: accountFor(regime, 'inventory_raw_materials'),
      toolsOrWip: accountFor(regime, 'inventory_wip'),
      finishedGoods: accountFor(regime, 'inventory_finished_goods'),
      merchandise: accountFor(regime, 'inventory_merchandise'),
      provision: accountFor(regime, 'inventory_provision') as InventoryProvisionContraAccount,
      shortage: null,
      cogs: accountFor(regime, 'cost_of_goods_sold') as InventoryProvisionExpenseAccount,
      pnlSummary: accountFor(regime, 'pnl_summary'),
    };
  }
  return {
    rawMaterials: accountFor(regime, 'inventory_raw_materials'),
    toolsOrWip: '153',
    finishedGoods: accountFor(regime, 'inventory_finished_goods'),
    merchandise: accountFor(regime, 'inventory_merchandise'),
    provision: accountFor(regime, 'inventory_provision') as InventoryProvisionContraAccount,
    shortage: '1381',
    cogs: accountFor(regime, 'cost_of_goods_sold') as InventoryProvisionExpenseAccount,
    pnlSummary: accountFor(regime, 'pnl_summary'),
  };
}

function matchesAccountPrefix(accountCode: string, prefix: string): boolean {
  return accountCode === prefix || accountCode.startsWith(prefix);
}

/** Returns true when a SKU stock account belongs to the regime's merchandise inventory root (156% in VN, 1200% in Global). */
export function isMerchandiseStockAccount(stockAccount: string, regime: AccountingRegime): boolean {
  return matchesAccountPrefix(stockAccount, inventoryHealthAccountsFor(regime).merchandise);
}

export interface InventoryProvisionJournalDraft {
  readonly direction: 'top_up' | 'reversal';
  readonly amount: string;
  readonly currency: string;
  readonly lines: readonly [
    { readonly account: string; readonly debit: string; readonly credit: string },
    { readonly account: string; readonly debit: string; readonly credit: string },
  ];
}

/**
 * Pure decimal.js builder for balanced inventory provision adjustment lines respecting the book
 * currency's ISO 4217 minor units (whole-dong for VND; 2 decimals for USD/EUR/GBP/SGD, etc.) and
 * the active regime's COGS/provision accounts (632/2294 for VN; 5000/1290 for Global).
 * Returns null when target equals existing balance (no adjustment needed).
 */
export function buildInventoryProvisionLines(input: {
  readonly regime: AccountingRegime;
  readonly existingProvision: string;
  readonly targetProvision: string;
  readonly bookCurrency?: string | undefined;
}): InventoryProvisionJournalDraft | null {
  const currency = (input.bookCurrency ?? 'VND').trim().toUpperCase();
  const scale = minorUnits(currency);
  const targetStr = checkAmount(input.targetProvision, currency);
  const targetDec = money(targetStr);
  if (targetDec.lt(ZERO)) {
    throw new RangeError('targetProvision must be non-negative');
  }
  const existingDec = money(input.existingProvision);
  if (existingDec.lt(ZERO)) {
    throw new RangeError('existingProvision must be non-negative');
  }
  const delta = targetDec.minus(existingDec).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
  if (delta.isZero()) return null;

  const accounts = inventoryHealthAccountsFor(input.regime);
  const direction: 'top_up' | 'reversal' = delta.gt(ZERO) ? 'top_up' : 'reversal';
  const amount = checkAmount(canonical(delta.abs()), currency);
  const debitAccount = direction === 'top_up' ? accounts.cogs : accounts.provision;
  const creditAccount = direction === 'top_up' ? accounts.provision : accounts.cogs;

  return {
    direction,
    amount,
    currency,
    lines: [
      { account: debitAccount, debit: amount, credit: '0' },
      { account: creditAccount, debit: '0', credit: amount },
    ],
  };
}

export interface BuildInventoryHealthInput {
  readonly period: string;
  readonly from: string;
  readonly to: string;
  readonly flowTo: string;
  readonly asOf: string;
  readonly periodDays: number;
  readonly legalEntityId: string;
  readonly regime: AccountingRegime;
  readonly costingMethod: StockCostingMethod;
  readonly gl152: string;
  readonly gl153: string;
  readonly gl155: string;
  readonly gl156: string;
  readonly existingProvision2294: string;
  readonly waitingShortage1381: string;
  readonly periodCogs: string;
  readonly skus: readonly InventoryHealthSkuInput[];
  readonly lastClosedMonth: string | null;
  readonly unclosedMonths: readonly string[];
  readonly unpostedProvisionalCogsVnd: string;
  readonly lockedThrough: string | null;
  readonly pendingProposalId: string | null;
  readonly itemsScanned: number;
  readonly itemsTruncated: boolean;
  readonly slowDeadLimit?: number | undefined;
  readonly negativeLimit?: number | undefined;
  readonly unpricedLimit?: number | undefined;
  readonly bookCurrency?: string | undefined;
}

function parseIsoDateUtcMs(iso: string): number {
  const parts = iso.split('-');
  const y = Number(parts[0] ?? 0);
  const m = Number(parts[1] ?? 1);
  const d = Number(parts[2] ?? 1);
  return Date.UTC(y, m - 1, d);
}

function roundMoney(value: Dec, scale = INVENTORY_HEALTH_MONEY_SCALE): string {
  return canonical(value.toDecimalPlaces(scale, Decimal.ROUND_HALF_UP));
}

function roundQty(value: Dec): string {
  return canonical(value.toDecimalPlaces(INVENTORY_HEALTH_QTY_SCALE, Decimal.ROUND_HALF_UP));
}

function roundUnitCost(value: Dec): string {
  return canonical(value.toDecimalPlaces(INVENTORY_HEALTH_UNIT_COST_SCALE, Decimal.ROUND_HALF_UP));
}

function toFixedDecimal(value: Dec, places: number): string {
  const rounded = value.toDecimalPlaces(places, Decimal.ROUND_HALF_UP);
  if (rounded.isZero()) return places > 0 ? `0.${'0'.repeat(places)}` : '0';
  return rounded.toFixed(places);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Calendar days elapsed between a move date and `asOf`, clamped to >= 0 (null if no reference date). */
export function computeDaysIdle(referenceDate: string | null, asOf: string): number | null {
  if (referenceDate === null) return null;
  const diff = Math.round((parseIsoDateUtcMs(asOf) - parseIsoDateUtcMs(referenceDate)) / DAY_MS);
  return Math.max(0, diff);
}

/**
 * Resolves the aging reference date for a positive-stock SKU:
 * - When `lastOutDate` exists and `currentStockAgeDate` is strictly newer (SKU restocked after a prior stockout
 *   or old FIFO layers fully consumed), uses `currentStockAgeDate` so freshly restocked inventory is not
 *   misclassified as `dead_180_plus`.
 * - When never sold (`lastOutDate === null`), prefers `currentStockAgeDate` (oldest remaining FIFO layer or
 *   receipt starting the current positive balance) over `lastInDate` so small top-ups do not reset stale stock.
 */
export function resolveInventoryAgingReferenceDate(sku: {
  readonly lastOutDate: string | null;
  readonly lastInDate: string | null;
  readonly currentStockAgeDate?: string | null | undefined;
}): string | null {
  const cycleDate = sku.currentStockAgeDate ?? null;
  if (sku.lastOutDate !== null) {
    if (cycleDate !== null && cycleDate > sku.lastOutDate) {
      return cycleDate;
    }
    return sku.lastOutDate;
  }
  return cycleDate ?? sku.lastInDate;
}

/** Deterministic 60/90/180d+ inventory aging bucket classifier. */
export function classifyInventoryAgingBucket(daysIdle: number | null): InventoryAgingBucketKey {
  if (daysIdle === null) return 'unknown_age';
  if (daysIdle < INVENTORY_AGING_SLOW_DAYS) return 'active_0_59';
  if (daysIdle < INVENTORY_AGING_STAGNANT_DAYS) return 'slow_60_89';
  if (daysIdle < INVENTORY_AGING_DEAD_DAYS) return 'stagnant_90_179';
  return 'dead_180_plus';
}

/**
 * Days Inventory Outstanding (DIO) = glInventoryGross * periodDays / periodCogs rounded to 1 decimal.
 * Returns null when periodCogs <= 0, glInventoryGross < 0, or periodDays <= 0.
 */
export function computeDioDays(
  glInventoryGross: string,
  periodCogs: string,
  periodDays: number,
): string | null {
  if (periodDays <= 0) return null;
  const gross = money(glInventoryGross);
  const cogs = money(periodCogs);
  if (cogs.lte(ZERO) || gross.lt(ZERO)) return null;
  return toFixedDecimal(gross.times(periodDays).div(cogs), 1);
}

/**
 * Upper bound for unclosed ended stock months:
 * - when `asOf` is month-end (YYYY-MM-lastDay): `min(previousMonth(today), asOfMonth)`
 * - when `asOf` is mid-month: `min(previousMonth(today), previousMonth(asOfMonth))` so the partial in-progress month is not flagged as unclosed.
 */
export function resolveUnclosedUpperMonth(today: string, asOf: string): string {
  const prevToday = previousMonth(today.slice(0, 7));
  const asOfMonth = asOf.slice(0, 7);
  const endedAsOfMonth = asOf === monthEnd(asOfMonth) ? asOfMonth : previousMonth(asOfMonth);
  return endedAsOfMonth < prevToday ? endedAsOfMonth : prevToday;
}

/**
 * Filters distinct YYYY-MM move months strictly after `lastClosedMonth` up through
 * `min(previousMonth(today), asOfMonth)`, sorted ascending.
 */
export function selectUnclosedMonths(
  moveMonths: readonly string[],
  lastClosedMonth: string | null,
  today: string,
  asOf: string,
): string[] {
  const upper = resolveUnclosedUpperMonth(today, asOf);
  const out = new Set<string>();
  for (const month of moveMonths) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) continue;
    if (lastClosedMonth !== null && month <= lastClosedMonth) continue;
    if (month > upper) continue;
    out.add(month);
  }
  return [...out].sort(compareStrings);
}

/**
 * Composite COGS & Inventory Valuation Health status:
 * - critical: negative-stock SKUs or unpriced outward-move SKUs
 * - warning: unclosed prior stock months, |gl156 - subledger156| >= 1 VND, or TK 1381 waiting shortage > 0
 * - healthy: otherwise
 */
export function evaluateCogsHealthStatus(input: {
  negativeStockCount: number;
  unpricedCount: number;
  unclosedMonthsCount: number;
  glSubledgerMismatch: boolean;
  waitingShortage1381: string;
}): InventoryCogsHealthStatus {
  if (input.negativeStockCount > 0 || input.unpricedCount > 0) return 'critical';
  if (
    input.unclosedMonthsCount > 0 ||
    input.glSubledgerMismatch ||
    money(input.waitingShortage1381).gt(ZERO)
  ) {
    return 'warning';
  }
  return 'healthy';
}

function resolveEstimatedUnitCost(
  lastReceiptUnitCost: string | null,
  fallbackUnitCost: string | null,
): Dec | null {
  if (lastReceiptUnitCost !== null) {
    const parsed = money(lastReceiptUnitCost);
    if (parsed.gt(ZERO)) return parsed;
  }
  if (fallbackUnitCost !== null) {
    const parsed = money(fallbackUnitCost);
    if (parsed.gt(ZERO)) return parsed;
  }
  return null;
}

export function buildInventoryHealthWorkbench(
  input: BuildInventoryHealthInput,
): FinanceInventoryHealthOut {
  const bookCurrency = (input.bookCurrency ?? 'VND').trim().toUpperCase();
  const bookScale = minorUnits(bookCurrency);
  const reconciliationTolerance = money(minorUnitStep(bookCurrency));
  const accounts = inventoryHealthAccountsFor(input.regime);
  const slowDeadLimit = Math.min(
    Math.max(1, Math.trunc(input.slowDeadLimit ?? INVENTORY_HEALTH_SLOW_DEAD_MAX)),
    INVENTORY_HEALTH_SLOW_DEAD_MAX,
  );
  const negativeLimit = Math.min(
    Math.max(1, Math.trunc(input.negativeLimit ?? INVENTORY_HEALTH_NEGATIVE_MAX)),
    INVENTORY_HEALTH_NEGATIVE_MAX,
  );
  const unpricedLimit = Math.min(
    Math.max(1, Math.trunc(input.unpricedLimit ?? INVENTORY_HEALTH_UNPRICED_MAX)),
    INVENTORY_HEALTH_UNPRICED_MAX,
  );

  // 1. GL balances & inventory net
  const gl152Dec = money(input.gl152);
  const gl153Dec = money(input.gl153);
  const gl155Dec = money(input.gl155);
  const gl156Dec = money(input.gl156);
  const glInventoryGrossDec = gl152Dec.plus(gl153Dec).plus(gl155Dec).plus(gl156Dec);
  const existingProvision2294Dec = money(input.existingProvision2294);
  const negative2294Anomaly = existingProvision2294Dec.lt(ZERO);
  const glInventoryNetDec = glInventoryGrossDec.minus(existingProvision2294Dec);
  const waitingShortage1381Dec =
    accounts.shortage !== null ? money(input.waitingShortage1381) : ZERO;
  const periodCogsDec = money(input.periodCogs);

  // 2. Sub-ledger aggregation, aging classification, negative stock, and unpriced moves
  const bucketCounts: Record<InventoryAgingBucketKey, number> = {
    active_0_59: 0,
    slow_60_89: 0,
    stagnant_90_179: 0,
    dead_180_plus: 0,
    unknown_age: 0,
  };
  const bucketValues: Record<InventoryAgingBucketKey, Dec> = {
    active_0_59: ZERO,
    slow_60_89: ZERO,
    stagnant_90_179: ZERO,
    dead_180_plus: ZERO,
    unknown_age: ZERO,
  };

  const isIntl = isInternationalRegime(input.regime);
  let subledger156Dec = ZERO;
  let subledgerRawDec = ZERO;
  let subledgerWipDec = ZERO;
  let subledgerFinishedDec = ZERO;
  let subledgerOtherDec = ZERO;
  let hasWipSkus = false;
  let subledgerTotalDec = ZERO;
  let positiveSkuCount = 0;
  let positiveStockValueDec = ZERO;
  let neverSoldCount = 0;
  let neverSoldValueDec = ZERO;
  let totalEstimatedUnderstatedCogsDec = ZERO;

  const slowDeadCandidates: InventorySlowDeadSkuRowOut[] = [];
  const negativeCandidates: InventoryNegativeStockSkuRowOut[] = [];
  const unpricedCandidates: InventoryUnpricedSkuRowOut[] = [];

  for (const sku of input.skus) {
    const closingQtyDec = money(sku.closingQuantity);
    const closingValDec = money(sku.closingValue);
    const outQtyDec = money(sku.outQuantity);

    subledgerTotalDec = subledgerTotalDec.plus(closingValDec);
    if (matchesAccountPrefix(sku.stockAccount, accounts.merchandise)) {
      subledger156Dec = subledger156Dec.plus(closingValDec);
    } else if (isIntl) {
      if (matchesAccountPrefix(sku.stockAccount, accounts.rawMaterials)) {
        subledgerRawDec = subledgerRawDec.plus(closingValDec);
      } else if (matchesAccountPrefix(sku.stockAccount, accounts.toolsOrWip)) {
        hasWipSkus = true;
        subledgerWipDec = subledgerWipDec.plus(closingValDec);
      } else if (matchesAccountPrefix(sku.stockAccount, accounts.finishedGoods)) {
        subledgerFinishedDec = subledgerFinishedDec.plus(closingValDec);
      } else {
        subledgerOtherDec = subledgerOtherDec.plus(closingValDec);
      }
    }

    if (closingQtyDec.gt(ZERO)) {
      positiveSkuCount += 1;
      positiveStockValueDec = positiveStockValueDec.plus(closingValDec);

      const referenceDate = resolveInventoryAgingReferenceDate(sku);
      const neverSold = sku.lastOutDate === null;
      const daysIdle = computeDaysIdle(referenceDate, input.asOf);
      const bucket = classifyInventoryAgingBucket(daysIdle);

      bucketCounts[bucket] += 1;
      bucketValues[bucket] = bucketValues[bucket].plus(closingValDec);

      if (neverSold) {
        neverSoldCount += 1;
        neverSoldValueDec = neverSoldValueDec.plus(closingValDec);
      }

      if (
        (bucket === 'slow_60_89' || bucket === 'stagnant_90_179' || bucket === 'dead_180_plus') &&
        daysIdle !== null
      ) {
        const unitCostVal =
          sku.unitCost !== null ? roundUnitCost(money(sku.unitCost)) : null;
        slowDeadCandidates.push({
          itemId: sku.itemId,
          code: sku.code,
          name: sku.name,
          unit: sku.unit,
          stockAccount: sku.stockAccount,
          closingQuantity: roundQty(closingQtyDec),
          closingValue: roundMoney(closingValDec),
          unitCost: unitCostVal,
          lastOutDate: sku.lastOutDate,
          lastInDate: sku.lastInDate,
          daysIdle,
          neverSold,
          bucket: bucket as InventorySlowDeadBucketKey,
        });
      }
    } else if (closingQtyDec.lt(ZERO)) {
      const shortfallDec = closingQtyDec.negated();
      const estCostDec = resolveEstimatedUnitCost(sku.lastReceiptUnitCost, sku.unitCost);
      const estUnderstatedDec =
        estCostDec !== null
          ? shortfallDec.times(estCostDec).toDecimalPlaces(bookScale, Decimal.ROUND_HALF_UP)
          : ZERO;
      totalEstimatedUnderstatedCogsDec = totalEstimatedUnderstatedCogsDec.plus(estUnderstatedDec);

      negativeCandidates.push({
        itemId: sku.itemId,
        code: sku.code,
        name: sku.name,
        unit: sku.unit,
        stockAccount: sku.stockAccount,
        closingQuantity: roundQty(closingQtyDec),
        shortfallQuantity: roundQty(shortfallDec),
        estimatedUnitCost: estCostDec !== null ? roundUnitCost(estCostDec) : null,
        estimatedUnderstatedCogsVnd: canonical(estUnderstatedDec),
        blocksStockClose: true,
      });
    }

    if (sku.unpricedMove) {
      unpricedCandidates.push({
        itemId: sku.itemId,
        code: sku.code,
        name: sku.name,
        unit: sku.unit,
        stockAccount: sku.stockAccount,
        outQuantity: roundQty(outQtyDec),
        closingQuantity: roundQty(closingQtyDec),
        blocksStockClose: true,
      });
    }
  }

  // 3. Deterministic sorts & caps (top 50 each)
  slowDeadCandidates.sort((a, b) => {
    const valCmp = money(b.closingValue).comparedTo(money(a.closingValue));
    if (valCmp !== 0) return valCmp;
    if (b.daysIdle !== a.daysIdle) return b.daysIdle - a.daysIdle;
    const codeCmp = compareStrings(a.code, b.code);
    if (codeCmp !== 0) return codeCmp;
    return compareStrings(a.itemId, b.itemId);
  });
  const slowDeadSkus = slowDeadCandidates.slice(0, slowDeadLimit);

  negativeCandidates.sort((a, b) => {
    const cogsCmp = money(b.estimatedUnderstatedCogsVnd).comparedTo(
      money(a.estimatedUnderstatedCogsVnd),
    );
    if (cogsCmp !== 0) return cogsCmp;
    const qtyCmp = money(b.shortfallQuantity).comparedTo(money(a.shortfallQuantity));
    if (qtyCmp !== 0) return qtyCmp;
    const codeCmp = compareStrings(a.code, b.code);
    if (codeCmp !== 0) return codeCmp;
    return compareStrings(a.itemId, b.itemId);
  });
  const negativeStockSkus = negativeCandidates.slice(0, negativeLimit);

  unpricedCandidates.sort((a, b) => {
    const outCmp = money(b.outQuantity).abs().comparedTo(money(a.outQuantity).abs());
    if (outCmp !== 0) return outCmp;
    const codeCmp = compareStrings(a.code, b.code);
    if (codeCmp !== 0) return codeCmp;
    return compareStrings(a.itemId, b.itemId);
  });
  const unpricedSkus = unpricedCandidates.slice(0, unpricedLimit);

  // 4. Bucket summaries
  const makeBucketSummary = (key: InventoryAgingBucketKey): InventoryAgingBucketSummaryOut => {
    const val = bucketValues[key];
    const sharePct = positiveStockValueDec.gt(ZERO)
      ? toFixedDecimal(val.div(positiveStockValueDec).times(HUNDRED), 2)
      : '0.00';
    return {
      skuCount: bucketCounts[key],
      closingValue: roundMoney(val),
      sharePct,
    };
  };

  const slowDeadTotalValueDec = bucketValues.slow_60_89
    .plus(bucketValues.stagnant_90_179)
    .plus(bucketValues.dead_180_plus);
  const stagnantAndDeadValueDec = bucketValues.stagnant_90_179.plus(bucketValues.dead_180_plus);

  // 5. GL vs sub-ledger tie-out & DIO
  // - VN (TT133/TT99): items are constrained to root 156, so tie-out compares GL 156 vs sub-ledger 156.
  // - International (US GAAP, UK GAAP, IFRS for SMEs): items may use 1200, 1210, 1220, or 1230;
  //   compare 1200, 1210, and 1230 individually (and 1220 when SKUs are assigned to it, since WIP
  //   can hold non-item balances) so opposite-sign gaps across accounts never cancel out.
  let subledgerTieoutDec = subledger156Dec;
  let reconciliationGap156Dec: Dec;
  let glSubledgerMismatch: boolean;
  if (isIntl) {
    const gapMerch = gl156Dec.minus(subledger156Dec);
    const gapRaw = gl152Dec.minus(subledgerRawDec);
    const gapFinished = gl155Dec.minus(subledgerFinishedDec);
    const gapWip = hasWipSkus ? gl153Dec.minus(subledgerWipDec) : ZERO;
    const gapOther = subledgerOtherDec.negated();
    glSubledgerMismatch =
      gapMerch.abs().gte(reconciliationTolerance) ||
      gapRaw.abs().gte(reconciliationTolerance) ||
      gapFinished.abs().gte(reconciliationTolerance) ||
      (hasWipSkus && gapWip.abs().gte(reconciliationTolerance)) ||
      gapOther.abs().gte(reconciliationTolerance);
    subledgerTieoutDec = subledgerTotalDec;
    const comparedGlDec = gl156Dec
      .plus(gl152Dec)
      .plus(gl155Dec)
      .plus(hasWipSkus ? gl153Dec : ZERO);
    const netGapDec = comparedGlDec.minus(subledgerTotalDec);
    const absGapSumDec = gapMerch
      .abs()
      .plus(gapRaw.abs())
      .plus(gapFinished.abs())
      .plus(hasWipSkus ? gapWip.abs() : ZERO)
      .plus(gapOther.abs());
    reconciliationGap156Dec =
      glSubledgerMismatch && netGapDec.abs().lt(reconciliationTolerance)
        ? absGapSumDec
        : netGapDec;
  } else {
    reconciliationGap156Dec = gl156Dec.minus(subledger156Dec);
    glSubledgerMismatch = reconciliationGap156Dec.abs().gte(reconciliationTolerance);
  }
  const glInventoryGrossStr = roundMoney(glInventoryGrossDec);
  const periodCogsStr = roundMoney(periodCogsDec);
  const dioDays = computeDioDays(glInventoryGrossStr, periodCogsStr, input.periodDays);

  // 6. COGS valuation health
  const unclosedMonths = [...input.unclosedMonths].sort(compareStrings);
  const unpostedProvisionalCogsStr = roundMoney(money(input.unpostedProvisionalCogsVnd), bookScale);
  const waitingShortage1381Str = roundMoney(waitingShortage1381Dec);
  const cogsStatus = evaluateCogsHealthStatus({
    negativeStockCount: negativeCandidates.length,
    unpricedCount: unpricedCandidates.length,
    unclosedMonthsCount: unclosedMonths.length,
    glSubledgerMismatch,
    waitingShortage1381: waitingShortage1381Str,
  });

  // 7. TT 48/2019/TT-BTC Art. 4 provision readiness hint (no fake statutory %)
  const hasNegativeStock = negativeCandidates.length > 0;
  const hasUnpricedMoves = unpricedCandidates.length > 0;
  const hasUnclosedPriorPeriods = unclosedMonths.length > 0;
  const hasWaitingShortage1381 = waitingShortage1381Dec.gt(ZERO);
  const periodLockedForAsOf = input.lockedThrough !== null && input.asOf <= input.lockedThrough;
  const readyForProposal =
    !input.itemsTruncated &&
    !hasNegativeStock &&
    !hasUnpricedMoves &&
    !hasUnclosedPriorPeriods &&
    !hasWaitingShortage1381 &&
    !glSubledgerMismatch &&
    !periodLockedForAsOf &&
    !negative2294Anomaly &&
    input.pendingProposalId === null;

  const existing2294Str = roundMoney(existingProvision2294Dec);

  return {
    period: input.period,
    from: input.from,
    to: input.to,
    flowTo: input.flowTo,
    asOf: input.asOf,
    legalEntityId: input.legalEntityId,
    regime: input.regime,
    costingMethod: input.costingMethod,
    gl: {
      gl152: roundMoney(gl152Dec),
      gl153: roundMoney(gl153Dec),
      gl155: roundMoney(gl155Dec),
      gl156: roundMoney(gl156Dec),
      glInventoryGross: glInventoryGrossStr,
      existingProvision2294: existing2294Str,
      negative2294Anomaly,
      glInventoryNet: roundMoney(glInventoryNetDec),
      waitingShortage1381: waitingShortage1381Str,
      subledger156Value: roundMoney(subledgerTieoutDec),
      subledgerTotalValue: roundMoney(subledgerTotalDec),
      reconciliationGap156: roundMoney(reconciliationGap156Dec),
      glSubledgerMismatch,
      periodCogs: periodCogsStr,
      periodDays: input.periodDays,
      dioDays,
    },
    aging: {
      buckets: {
        active_0_59: makeBucketSummary('active_0_59'),
        slow_60_89: makeBucketSummary('slow_60_89'),
        stagnant_90_179: makeBucketSummary('stagnant_90_179'),
        dead_180_plus: makeBucketSummary('dead_180_plus'),
        unknown_age: makeBucketSummary('unknown_age'),
      },
      positiveSkuCount,
      positiveStockValue: roundMoney(positiveStockValueDec),
      slowDeadTotalCount: slowDeadCandidates.length,
      slowDeadReturnedCount: slowDeadSkus.length,
      slowDeadTruncated: slowDeadCandidates.length > slowDeadSkus.length,
      slowDeadTotalValue: roundMoney(slowDeadTotalValueDec),
      stagnantAndDeadValue: roundMoney(stagnantAndDeadValueDec),
      dead180PlusValue: roundMoney(bucketValues.dead_180_plus),
      neverSoldCount,
      neverSoldValue: roundMoney(neverSoldValueDec),
    },
    slowDeadSkus,
    negativeStockSkus,
    unpricedSkus,
    cogsHealth: {
      status: cogsStatus,
      negativeStockCount: negativeCandidates.length,
      negativeStockReturnedCount: negativeStockSkus.length,
      negativeStockTruncated: negativeCandidates.length > negativeStockSkus.length,
      totalEstimatedUnderstatedCogsVnd: canonical(totalEstimatedUnderstatedCogsDec),
      unpricedCount: unpricedCandidates.length,
      unpricedReturnedCount: unpricedSkus.length,
      unpricedTruncated: unpricedCandidates.length > unpricedSkus.length,
      lastClosedMonth: input.lastClosedMonth,
      unclosedMonths,
      unpostedProvisionalCogsVnd: unpostedProvisionalCogsStr,
    },
    provisionHint: {
      legalCitationId: INVENTORY_PROVISION_LEGAL_CITATION_ID,
      existing2294Balance: existing2294Str,
      stagnantAndDeadValue: roundMoney(stagnantAndDeadValueDec),
      dead180PlusValue: roundMoney(bucketValues.dead_180_plus),
      prerequisites: {
        hasNegativeStock,
        hasUnpricedMoves,
        hasUnclosedPriorPeriods,
        waitingShortage1381: waitingShortage1381Str,
        hasWaitingShortage1381,
        periodLockedForAsOf,
        negative2294Anomaly,
        readyForProposal,
      },
      proposalTag: inventoryProvisionKey(input.asOf),
      pendingProposalId: input.pendingProposalId,
      accounts: {
        expense: accounts.cogs,
        provision: accounts.provision,
      },
      requiresHumanApproval: true,
    },
    itemsScanned: input.itemsScanned,
    itemsTruncated: input.itemsTruncated,
  };
}
