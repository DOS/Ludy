// SPDX-License-Identifier: AGPL-3.0-only
// The `deliveryTotals` the order read returns (#12061), worked out from a test's delivery batches the way the server's SQL does. A reversed batch has no time of its own here, so
// `everFullyDelivered` takes every batch as delivered before any was taken back; a test of another order of events sets it itself.
import type { SalesOrderDelivery, SalesOrderDeliveryTotals } from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';

export function deliveryTotalsOf(lines: ReadonlyArray<{ lineNo: number; kind: string; quantity: string | null }>, deliveries: readonly SalesOrderDelivery[]): SalesOrderDeliveryTotals[] {
  return lines.flatMap((line) => {
    if (line.kind !== 'item' || line.quantity === null) return [];
    const own = deliveries.filter((d) => d.lineNo === line.lineNo);
    const sum = (rows: readonly SalesOrderDelivery[]) => rows.reduce((acc, d) => acc.plus(money(d.quantity)), money('0'));
    const delivered = sum(own.filter((d) => !d.reversed));
    return [
      {
        lineNo: line.lineNo,
        deliveredQuantity: delivered.toFixed(),
        remainingQuantity: Decimal.max(money('0'), money(line.quantity).minus(delivered)).toFixed(),
        reversedQuantity: sum(own.filter((d) => d.reversed)).toFixed(),
        deliveryCount: own.length,
        everFullyDelivered: sum(own).greaterThanOrEqualTo(money(line.quantity)),
      },
    ];
  });
}
