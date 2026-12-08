// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic inter-warehouse stock rebalancing planner (#7041, Refs #2525, #2499; Build 14c).
// All arithmetic goes through decimal.js (@ludy/l10n-vn money helpers); zero JS numbers for quantities.
import { Decimal, money } from '@ludy/l10n-vn';
import type { StockTransferSuggestionPair } from '@ludy/kernel-contract';
import { plainQuantity } from './stock.ts';

export interface WarehouseStockPoint {
  warehouseId: string;
  warehouseCode: string;
  warehouseName: string;
  onHand: string;
}

export interface ItemWarehouseBalances {
  itemId: string;
  itemCode: string;
  itemName: string;
  unit: string;
  balances: readonly WarehouseStockPoint[];
}

export function planStockRebalancing(
  items: readonly ItemWarehouseBalances[],
  limit = 10,
): StockTransferSuggestionPair[] {
  const suggestions: StockTransferSuggestionPair[] = [];

  for (const item of items) {
    if (item.balances.length < 2) continue;

    const points = item.balances.map((b) => ({
      ...b,
      qty: money(b.onHand),
    }));

    let positiveTotal = money('0');
    for (const p of points) {
      if (p.qty.greaterThan(0)) positiveTotal = positiveTotal.plus(p.qty);
    }
    if (!positiveTotal.greaterThan(0)) continue;

    const count = new Decimal(points.length);
    const rawTarget = positiveTotal.dividedBy(count);
    const target = rawTarget.greaterThanOrEqualTo(1)
      ? rawTarget.toDecimalPlaces(0, Decimal.ROUND_DOWN)
      : rawTarget.toDecimalPlaces(2, Decimal.ROUND_DOWN);
    if (!target.greaterThan(0)) continue;

    const halfTarget = target.dividedBy(2);

    const donors = points
      .filter((p) => p.qty.greaterThan(target))
      .map((p) => ({ point: p, surplus: p.qty.minus(target) }))
      .sort((a, b) => {
        const cmp = b.surplus.comparedTo(a.surplus);
        return cmp !== 0 ? cmp : a.point.warehouseCode.localeCompare(b.point.warehouseCode);
      });

    const recipients = points
      .filter((p) => p.qty.lessThanOrEqualTo(0) || p.qty.lessThan(halfTarget))
      .map((p) => {
        const baseNeed = p.qty.lessThan(0) ? p.qty.negated().plus(target) : target.minus(p.qty);
        return { point: p, need: baseNeed };
      })
      .filter((r) => r.need.greaterThan(0))
      .sort((a, b) => {
        const cmp = a.point.qty.comparedTo(b.point.qty);
        return cmp !== 0 ? cmp : a.point.warehouseCode.localeCompare(b.point.warehouseCode);
      });

    if (donors.length === 0 || recipients.length === 0) continue;

    for (const recipient of recipients) {
      if (!recipient.need.greaterThan(0)) continue;
      for (const donor of donors) {
        if (!donor.surplus.greaterThan(0)) continue;
        if (donor.point.warehouseId === recipient.point.warehouseId) continue;

        const rawMove = Decimal.min(donor.surplus, recipient.need);
        const moveQty = rawMove.greaterThanOrEqualTo(1)
          ? rawMove.toDecimalPlaces(0, Decimal.ROUND_DOWN)
          : rawMove.toDecimalPlaces(2, Decimal.ROUND_DOWN);
        if (!moveQty.greaterThan(0)) continue;

        donor.surplus = donor.surplus.minus(moveQty);
        recipient.need = recipient.need.minus(moveQty);

        suggestions.push({
          itemId: item.itemId,
          itemCode: item.itemCode,
          itemName: item.itemName,
          unit: item.unit,
          fromWarehouseId: donor.point.warehouseId,
          fromWarehouseCode: donor.point.warehouseCode,
          fromWarehouseName: donor.point.warehouseName,
          fromOnHand: plainQuantity(donor.point.qty.toFixed()),
          toWarehouseId: recipient.point.warehouseId,
          toWarehouseCode: recipient.point.warehouseCode,
          toWarehouseName: recipient.point.warehouseName,
          toOnHand: plainQuantity(recipient.point.qty.toFixed()),
          suggestedQuantity: plainQuantity(moveQty.toFixed()),
        });
        break;
      }
    }
  }

  suggestions.sort((a, b) => {
    const aEmpty = money(a.toOnHand).lessThanOrEqualTo(0) ? 0 : 1;
    const bEmpty = money(b.toOnHand).lessThanOrEqualTo(0) ? 0 : 1;
    if (aEmpty !== bEmpty) return aEmpty - bEmpty;
    const qtyCmp = money(b.suggestedQuantity).comparedTo(money(a.suggestedQuantity));
    if (qtyCmp !== 0) return qtyCmp;
    const codeCmp = a.itemCode.localeCompare(b.itemCode);
    if (codeCmp !== 0) return codeCmp;
    const fromCmp = a.fromWarehouseCode.localeCompare(b.fromWarehouseCode);
    return fromCmp !== 0 ? fromCmp : a.toWarehouseCode.localeCompare(b.toWarehouseCode);
  });

  return suggestions.slice(0, Math.max(0, limit));
}
