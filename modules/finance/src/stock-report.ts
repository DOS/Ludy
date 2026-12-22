// SPDX-License-Identifier: AGPL-3.0-only
// The stock reports (#2513, plan stock-and-marketplaces.md section 8.3), read-only: nothing here writes, posts or closes a month.
// - finance.stock.report (every role reads): per item and for one month, the opening, in, out and closing quantity and value, and the unit cost, the weighted average way
//   (domain/stock-cost.ts). A purchase line's amount is what a stock-in brings in; what leaves is valued at the month's average.
// - finance.stock.card (every role reads): an item's moves of a month in order with the balance after each, the stock card.
// - finance.stock.periods (every role reads): the months a person has closed, with the cost that was posted.
// The cost is provisional until the month is closed (stock-close.ts). A closed month is read from what the close stored (stock_period_item), never folded again, and the months after
// it open with its closing; so a figure of a closed month does not move with a later change of the rules or of the rounding.
// Quantities and values are decimal strings made by decimal.js; the reads keep the caller's own row policies, so an entity the caller may not see is not in them.
import { sql } from 'kysely';
import {
  zStockCardInput,
  zStockPeriodsInput,
  zStockReportInput,
  type StockCard,
  type StockCostingMethod,
  type StockPeriod,
  type StockReportRow,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';
import { minorUnits, orgBookCurrency } from './book-currency.ts';
import {
  monthFiguresWithMoveCosts,
  nextMonth,
  previousMonth,
  type CostMove,
  type FifoLayer,
  type MonthFigures,
  type OpeningBalance,
  type PriorMoveReturnState,
} from './domain/stock-cost.ts';
import { plainQuantity } from './domain/stock.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { readStockCostingMethod, readStockCostingMethodsForYear } from './stock-costing.ts';
import { loadWarehouseForRead } from './stock-warehouse.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export interface StockCostMoveRow {
  id: string;
  item_id: string;
  warehouse_id: string | null;
  move_date: string;
  quantity: string;
  source_type: 'document_line' | 'manual' | 'manual_return' | 'reversal' | 'order_line' | 'count' | 'crm_order_line' | 'sale_return' | 'transfer';
  document_id: string | null;
  line_no: number | null;
  reverses_move_id: string | null;
  return_of_move_id: string | null;
  is_opening: boolean;
  // True for both direct transfer moves and reversals of transfer moves, so entity-wide costing excludes balanced transfer pairs symmetrically.
  is_transfer_move: boolean;
  // The value a purchase line brought in, negative for the reversal of such a move; null for any other move.
  value: string | null;
}

// The moves of the org's items (an entity's, or every entity the caller sees) up to the end of `month`, in order, each with the value it brought in.
// `from` leaves out the moves before that date (a close reads only the months after the last closed one, whose figures are stored).
export async function movesUpTo(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  month: string,
  filter: { legalEntityId?: string | undefined; itemId?: string | undefined; itemIds?: readonly string[] | undefined; from?: string | undefined },
): Promise<StockCostMoveRow[]> {
  if (filter.itemIds && filter.itemIds.length === 0) return [];
  const before = `${nextMonth(month)}-01`;
  if (filter.from !== undefined && filter.from >= before) return [];
  const { rows } = await sql<StockCostMoveRow>`
    SELECT m.id::text AS id, m.item_id::text AS item_id, m.warehouse_id::text AS warehouse_id, m.move_date::text AS move_date, m.quantity::text AS quantity, m.source_type, m.document_id::text AS document_id, m.line_no,
           m.reverses_move_id::text AS reverses_move_id, m.return_of_move_id::text AS return_of_move_id, m.is_opening,
           (m.source_type = 'transfer' OR (m.source_type = 'reversal' AND rev_orig.source_type = 'transfer')) AS is_transfer_move,
           CASE
             WHEN m.source_type = 'document_line' THEN (
               SELECT l.amount::text FROM ludy_finance.purchase_line l JOIN ludy_finance.purchase_document d ON d.org_id = l.org_id AND d.id = l.document_id
               WHERE l.org_id = m.org_id AND l.document_id = m.document_id AND l.line_no = m.line_no AND d.direction = 'purchase')
             WHEN m.source_type = 'count' THEN m.amount::text
             WHEN m.source_type = 'manual' AND m.amount IS NOT NULL THEN m.amount::text
             WHEN m.source_type = 'reversal' THEN (
               SELECT (-l.amount)::text FROM ludy_finance.stock_move o
               JOIN ludy_finance.purchase_line l ON l.org_id = o.org_id AND l.document_id = o.document_id AND l.line_no = o.line_no
               JOIN ludy_finance.purchase_document d ON d.org_id = l.org_id AND d.id = l.document_id
               WHERE o.org_id = m.org_id AND o.id = m.reverses_move_id AND o.source_type = 'document_line' AND d.direction = 'purchase')
           END AS value
    FROM ludy_finance.stock_move m
    JOIN ludy_finance.stock_item i ON i.org_id = m.org_id AND i.id = m.item_id
    LEFT JOIN ludy_finance.stock_move rev_orig ON m.source_type = 'reversal' AND rev_orig.org_id = m.org_id AND rev_orig.id = m.reverses_move_id
    WHERE m.org_id = ${ctx.orgId}::uuid
      AND m.move_date < ${before}::date
      AND (${filter.from ?? null}::date IS NULL OR m.move_date >= ${filter.from ?? null}::date)
      AND (${filter.legalEntityId ?? null}::uuid IS NULL OR i.legal_entity_id = ${filter.legalEntityId ?? null}::uuid)
      AND (${filter.itemId ?? null}::uuid IS NULL OR m.item_id = ${filter.itemId ?? null}::uuid)
      ${filter.itemIds ? sql`AND m.item_id = ANY (${[...filter.itemIds]}::uuid[])` : sql``}
    ORDER BY m.item_id, m.move_date, m.id`.execute(ctx.trx);
  return rows;
}

export const costOf = (move: StockCostMoveRow): CostMove => ({
  id: move.id,
  date: move.move_date,
  quantity: move.quantity,
  value: move.value,
  sourceType: move.is_transfer_move ? 'transfer' : move.source_type,
  reversesMoveId: move.reverses_move_id,
  returnOfMoveId: move.return_of_move_id,
});

// What a close stored of one item for one month, as the figures of a month.
interface SnapshotRow {
  item_id: string;
  legal_entity_id: string;
  month: string;
  opening_quantity: string;
  opening_value: string;
  in_quantity: string;
  in_value: string;
  out_quantity: string;
  out_value: string;
  closing_quantity: string;
  closing_value: string;
  unit_cost: string | null;
}

// The last closed month of each legal entity on or before `month`, its costing method, what that close stored of each item, and any remaining FIFO layers.
export interface ClosedMonths {
  lastByEntity: Map<string, string>;
  methodByEntity: Map<string, StockCostingMethod>;
  snapshots: Map<string, SnapshotRow>;
  layers: Map<string, FifoLayer[]>;
}

export async function closedMonths(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  month: string,
  legalEntityId: string | undefined,
  itemIds?: readonly string[] | undefined,
): Promise<ClosedMonths> {
  const { rows: periods } = await sql<{ id: string; legal_entity_id: string; month: string; costing_method: StockCostingMethod }>`
    SELECT p.id::text AS id, p.legal_entity_id::text AS legal_entity_id, pg_catalog.to_char(p.period_month, 'YYYY-MM') AS month, p.costing_method
    FROM ludy_finance.stock_period p
    WHERE p.org_id = ${ctx.orgId}::uuid AND p.period_month <= ${`${month}-01`}::date
      AND (${legalEntityId ?? null}::uuid IS NULL OR p.legal_entity_id = ${legalEntityId ?? null}::uuid)`.execute(ctx.trx);
  const lastByEntity = new Map<string, string>();
  const methodByEntity = new Map<string, StockCostingMethod>();
  for (const p of periods) {
    const was = lastByEntity.get(p.legal_entity_id);
    if (was === undefined || p.month > was) {
      lastByEntity.set(p.legal_entity_id, p.month);
      methodByEntity.set(p.legal_entity_id, p.costing_method);
    }
  }
  const last = periods.filter((p) => lastByEntity.get(p.legal_entity_id) === p.month).map((p) => p.id);
  const snapshots = new Map<string, SnapshotRow>();
  const layers = new Map<string, FifoLayer[]>();
  if (last.length > 0 && (!itemIds || itemIds.length > 0)) {
    const { rows } = await sql<SnapshotRow>`
      SELECT i.item_id::text AS item_id, i.legal_entity_id::text AS legal_entity_id, pg_catalog.to_char(p.period_month, 'YYYY-MM') AS month,
             i.opening_quantity::text AS opening_quantity, i.opening_value::text AS opening_value, i.in_quantity::text AS in_quantity, i.in_value::text AS in_value,
             i.out_quantity::text AS out_quantity, i.out_value::text AS out_value, i.closing_quantity::text AS closing_quantity, i.closing_value::text AS closing_value,
             i.unit_cost::text AS unit_cost
      FROM ludy_finance.stock_period_item i JOIN ludy_finance.stock_period p ON p.org_id = i.org_id AND p.id = i.period_id
      WHERE i.org_id = ${ctx.orgId}::uuid AND i.period_id = ANY (${last}::uuid[])
        ${itemIds ? sql`AND i.item_id = ANY (${[...itemIds]}::uuid[])` : sql``}`.execute(ctx.trx);
    for (const r of rows) snapshots.set(r.item_id, r);

    const { rows: layerRows } = await sql<{
      item_id: string;
      source_date: string;
      source_move_id: string | null;
      remaining_quantity: string;
      unit_cost: string;
      remaining_value: string;
    }>`
      SELECT l.item_id::text AS item_id, l.source_date::text AS source_date, l.source_move_id::text AS source_move_id,
             l.remaining_quantity::text AS remaining_quantity, l.unit_cost::text AS unit_cost, l.remaining_value::text AS remaining_value
      FROM ludy_finance.stock_period_layer l
      WHERE l.org_id = ${ctx.orgId}::uuid AND l.period_id = ANY (${last}::uuid[])
        ${itemIds ? sql`AND l.item_id = ANY (${[...itemIds]}::uuid[])` : sql``}
      ORDER BY l.item_id, l.layer_seq ASC`.execute(ctx.trx);
    for (const lr of layerRows) {
      const entry: FifoLayer = {
        sourceDate: lr.source_date,
        sourceMoveId: lr.source_move_id,
        remainingQuantity: lr.remaining_quantity,
        unitCost: lr.unit_cost,
        remainingValue: lr.remaining_value,
      };
      const bucket = layers.get(lr.item_id);
      if (bucket) bucket.push(entry);
      else layers.set(lr.item_id, [entry]);
    }
  }
  return { lastByEntity, methodByEntity, snapshots, layers };
}

const plain = (value: string): string => {
  const text = money(value).toFixed();
  return text === '-0' ? '0' : text;
};

function fromSnapshot(s: SnapshotRow): MonthFigures {
  return {
    month: s.month,
    openingQuantity: plain(s.opening_quantity),
    openingValue: plain(s.opening_value),
    inQuantity: plain(s.in_quantity),
    inValue: plain(s.in_value),
    outQuantity: plain(s.out_quantity),
    outValue: plain(s.out_value),
    closingQuantity: plain(s.closing_quantity),
    closingValue: plain(s.closing_value),
    unitCost: s.unit_cost === null ? null : plain(money(s.unit_cost).toDecimalPlaces(6).toFixed()),
  };
}

interface PriorCostMemo {
  // Memoized closed-month per-move costs keyed by `${legalEntityId}::${month}::${itemId}`.
  closedMoveCosts: Map<string, Map<string, string>>;
  // Memoized closed-month return move restored (quantity, value) keyed by `${legalEntityId}::${month}::${itemId}`.
  closedReturnRecords: Map<string, Map<string, { linkedId: string; quantity: string; value: string }>>;
  // Memoized closedMonths lookups keyed by `${legalEntityId}::${month}::${sortedItemIds}`.
  closedSnapshots: Map<string, ClosedMonths>;
  bookCurrency?: string | undefined;
}

function createPriorCostMemo(bookCurrency?: string | undefined): PriorCostMemo {
  return {
    closedMoveCosts: new Map(),
    closedReturnRecords: new Map(),
    closedSnapshots: new Map(),
    ...(bookCurrency !== undefined ? { bookCurrency } : {}),
  };
}

function formatDisplayUnitCost(raw: string): string {
  return plain(money(raw).toDecimalPlaces(6).toFixed());
}

function snapshotMatchesFigures(snap: SnapshotRow | undefined, figures: MonthFigures): boolean {
  if (!snap) return true;
  return (
    money(snap.out_value).equals(money(figures.outValue)) &&
    money(snap.closing_value).equals(money(figures.closingValue))
  );
}

async function loadClosedMemo(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  month: string,
  legalEntityId: string,
  itemIds: readonly string[],
  memo: PriorCostMemo,
): Promise<ClosedMonths> {
  const key = `${legalEntityId}::${month}::${[...itemIds].sort().join(',')}`;
  const cached = memo.closedSnapshots.get(key);
  if (cached) return cached;
  const loaded = await closedMonths(ctx, month, legalEntityId, itemIds);
  memo.closedSnapshots.set(key, loaded);
  return loaded;
}

async function computeClosedMonthMoveUnitCosts(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  closedMonth: string,
  legalEntityId: string,
  itemIds: readonly string[],
  method: StockCostingMethod,
  closedAtMonth: ClosedMonths,
  memo: PriorCostMemo,
): Promise<Map<string, Map<string, string>>> {
  const out = new Map<string, Map<string, string>>();
  if (itemIds.length === 0) return out;

  const missingItemIds: string[] = [];
  for (const itemId of itemIds) {
    const cacheKey = `${legalEntityId}::${closedMonth}::${itemId}`;
    const cached = memo.closedMoveCosts.get(cacheKey);
    if (cached) {
      out.set(itemId, cached);
    } else {
      missingItemIds.push(itemId);
    }
  }
  if (missingItemIds.length === 0) return out;

  if (memo.bookCurrency === undefined) {
    memo.bookCurrency = await orgBookCurrency(ctx);
  }
  const prevClosed = await loadClosedMemo(ctx, previousMonth(closedMonth), legalEntityId, missingItemIds, memo);
  const prevLast = prevClosed.lastByEntity.get(legalEntityId);
  const from = prevLast === undefined ? undefined : `${nextMonth(prevLast)}-01`;
  const monthMoves = await movesUpTo(ctx, closedMonth, {
    legalEntityId,
    itemIds: missingItemIds,
    ...(from ? { from } : {}),
  });
  // Strictly follow references to earlier months (< closedMonth), guaranteeing finite termination
  // for arbitrarily long multi-year return chains with no fixed depth cap.
  const nestedPrior = await resolvePriorMoveContextInternal(ctx, monthMoves, memo, closedMonth);

  const byItem = new Map<string, StockCostMoveRow[]>();
  for (const m of monthMoves) {
    const bucket = byItem.get(m.item_id);
    if (bucket) bucket.push(m);
    else byItem.set(m.item_id, [m]);
  }

  const closeScale = minorUnits(memo.bookCurrency.trim().toUpperCase());
  for (const itemId of missingItemIds) {
    const own = byItem.get(itemId) ?? [];
    const cacheKey = `${legalEntityId}::${closedMonth}::${itemId}`;
    if (own.length === 0) {
      const empty = new Map<string, string>();
      memo.closedMoveCosts.set(cacheKey, empty);
      out.set(itemId, empty);
      continue;
    }
    const prevSnap = prevClosed.snapshots.get(itemId);
    const opening: OpeningBalance | undefined =
      prevLast !== undefined
        ? prevSnap
          ? { quantity: prevSnap.closing_quantity, value: prevSnap.closing_value }
          : { quantity: '0', value: '0' }
        : undefined;
    const openingLayers = method === 'fifo' && prevLast !== undefined ? prevClosed.layers.get(itemId) : undefined;
    const priorForItem = nestedPrior.unitCostsByItem.get(itemId);
    const priorReturnsForItem = nestedPrior.returnsByItem.get(itemId);
    const costMoves = own.map(costOf);
    const closedSnap = closedAtMonth.snapshots.get(itemId);

    const withPrior = monthFiguresWithMoveCosts(costMoves, closedMonth, {
      scale: closeScale,
      method,
      ...(opening ? { opening } : {}),
      ...(openingLayers ? { openingLayers } : {}),
      ...(priorForItem && priorForItem.size > 0 ? { priorMoveUnitCosts: priorForItem } : {}),
      ...(priorReturnsForItem && priorReturnsForItem.size > 0 ? { priorMoveReturns: priorReturnsForItem } : {}),
    });

    // Preserve posted closed-period figures: if an older month was closed before #11832 cumulative
    // return rounding or before #11700 cross-period priorMoveUnitCosts existed, fall back through
    // legacy replay modes so per-move costs are never discarded when a historical snapshot matches.
    let chosen = withPrior;
    if (closedSnap && (!chosen || !snapshotMatchesFigures(closedSnap, chosen.figures))) {
      if (priorForItem && priorForItem.size > 0) {
        const legacyWithPrior = monthFiguresWithMoveCosts(costMoves, closedMonth, {
          scale: closeScale,
          method,
          ...(opening ? { opening } : {}),
          ...(openingLayers ? { openingLayers } : {}),
          priorMoveUnitCosts: priorForItem,
          legacyPerReturnRounding: true,
        });
        if (legacyWithPrior && snapshotMatchesFigures(closedSnap, legacyWithPrior.figures)) {
          chosen = legacyWithPrior;
        }
      }
      if (!chosen || !snapshotMatchesFigures(closedSnap, chosen.figures)) {
        const legacy = monthFiguresWithMoveCosts(costMoves, closedMonth, {
          scale: closeScale,
          method,
          ...(opening ? { opening } : {}),
          ...(openingLayers ? { openingLayers } : {}),
          legacyPerReturnRounding: true,
        });
        if (legacy && snapshotMatchesFigures(closedSnap, legacy.figures)) {
          chosen = legacy;
        }
      }
    }

    const matched = chosen && (!closedSnap || snapshotMatchesFigures(closedSnap, chosen.figures)) ? chosen : null;
    const costs = matched ? matched.moveUnitCosts : new Map<string, string>();
    const retRecs = matched?.returnMoveRecords ?? new Map();
    memo.closedMoveCosts.set(cacheKey, costs);
    memo.closedReturnRecords.set(cacheKey, retRecs);
    out.set(itemId, costs);
  }
  return out;
}

export interface PriorMoveContext {
  unitCostsByItem: Map<string, Map<string, string>>;
  returnsByItem: Map<string, Map<string, PriorMoveReturnState>>;
}

async function resolvePriorMoveContextInternal(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  moves: readonly StockCostMoveRow[],
  memo: PriorCostMemo,
  strictlyBeforeMonth?: string | undefined,
): Promise<PriorMoveContext> {
  const result = new Map<string, Map<string, string>>();
  const returnsByItem = new Map<string, Map<string, PriorMoveReturnState>>();
  if (moves.length === 0) return { unitCostsByItem: result, returnsByItem };

  const presentIds = new Set<string>();
  const minMoveMonthByItem = new Map<string, string>();
  for (const m of moves) {
    presentIds.add(m.id);
    const ym = m.move_date.slice(0, 7);
    const cur = minMoveMonthByItem.get(m.item_id);
    if (cur === undefined || ym < cur) minMoveMonthByItem.set(m.item_id, ym);
  }

  const missingRefIds = new Set<string>();
  const returnTargetIds = new Set<string>();
  for (const m of moves) {
    if (m.value !== null || m.is_transfer_move) continue;
    const isPos = money(m.quantity).greaterThan(0);
    const refId = isPos ? (m.return_of_move_id ?? m.reverses_move_id) : m.reverses_move_id;
    if (refId && !presentIds.has(refId)) {
      missingRefIds.add(refId);
      if (isPos && m.return_of_move_id && !presentIds.has(m.return_of_move_id)) {
        returnTargetIds.add(m.return_of_move_id);
      }
    }
  }
  if (missingRefIds.size === 0) return { unitCostsByItem: result, returnsByItem };

  const { rows: origRows } = await sql<{
    id: string;
    item_id: string;
    legal_entity_id: string;
    quantity: string;
    month: string;
    return_of_move_id: string | null;
    reverses_move_id: string | null;
  }>`
    SELECT m.id::text AS id, m.item_id::text AS item_id, m.legal_entity_id::text AS legal_entity_id,
           m.quantity::text AS quantity,
           pg_catalog.to_char(m.move_date, 'YYYY-MM') AS month,
           m.return_of_move_id::text AS return_of_move_id,
           m.reverses_move_id::text AS reverses_move_id
    FROM ludy_finance.stock_move m
    WHERE m.org_id = ${ctx.orgId}::uuid
      AND m.id = ANY (${[...missingRefIds]}::uuid[])`.execute(ctx.trx);
  if (origRows.length === 0) return { unitCostsByItem: result, returnsByItem };
  const origMetaById = new Map(origRows.map((r) => [r.id, { month: r.month, quantity: r.quantity }]));

  const byEntityMonth = new Map<
    string,
    { legalEntityId: string; month: string; items: Map<string, { refMoveIds: string[]; hasLinkedRef: boolean }> }
  >();
  for (const r of origRows) {
    // Termination invariant: only follow references to strictly earlier months when walking closed chains.
    if (strictlyBeforeMonth !== undefined && r.month >= strictlyBeforeMonth) continue;
    const key = `${r.legal_entity_id}::${r.month}`;
    let group = byEntityMonth.get(key);
    if (!group) {
      group = { legalEntityId: r.legal_entity_id, month: r.month, items: new Map() };
      byEntityMonth.set(key, group);
    }
    const isLinked = r.return_of_move_id !== null || r.reverses_move_id !== null;
    const entry = group.items.get(r.item_id);
    if (entry) {
      entry.refMoveIds.push(r.id);
      if (isLinked) entry.hasLinkedRef = true;
    } else {
      group.items.set(r.item_id, { refMoveIds: [r.id], hasLinkedRef: isLinked });
    }
  }

  const setCost = (itemId: string, moveId: string, unitCost: string) => {
    let bucket = result.get(itemId);
    if (!bucket) {
      bucket = new Map();
      result.set(itemId, bucket);
    }
    bucket.set(moveId, unitCost);
  };

  // Resolve oldest closed months first so memoized results are reused by newer months in the same call.
  const orderedGroups = [...byEntityMonth.values()].sort((a, b) =>
    a.month < b.month ? -1 : a.month > b.month ? 1 : a.legalEntityId < b.legalEntityId ? -1 : a.legalEntityId > b.legalEntityId ? 1 : 0,
  );

  for (const group of orderedGroups) {
    const itemIds = [...group.items.keys()];
    const closedAtOrig = await loadClosedMemo(ctx, group.month, group.legalEntityId, itemIds, memo);
    if (closedAtOrig.lastByEntity.get(group.legalEntityId) !== group.month) continue;

    const origMethod = closedAtOrig.methodByEntity.get(group.legalEntityId) ?? 'monthly_weighted_average';
    if (origMethod === 'monthly_weighted_average') {
      const replayItems: Array<[string, string[]]> = [];
      for (const [itemId, { refMoveIds, hasLinkedRef }] of group.items) {
        const snap = closedAtOrig.snapshots.get(itemId);
        if (!snap) continue;
        // Fast path: when no referenced move is itself a linked return/reversal and
        // `(opening_value + in_value) / (opening_quantity + in_quantity)` matches the stored
        // 6-decimal `unit_cost`, use that exact ratio directly with zero extra queries.
        if (!hasLinkedRef) {
          const poolQty = money(snap.opening_quantity).plus(money(snap.in_quantity));
          if (poolQty.greaterThan(0)) {
            const recomputed = money(snap.opening_value).plus(money(snap.in_value)).dividedBy(poolQty);
            if (
              snap.unit_cost === null ||
              recomputed.toDecimalPlaces(6).equals(money(snap.unit_cost).toDecimalPlaces(6))
            ) {
              const text = recomputed.toFixed();
              const unitCost = text === '-0' ? '0' : text;
              for (const refMoveId of refMoveIds) setCost(itemId, refMoveId, unitCost);
              continue;
            }
          }
        }
        // Snapshot diverged from raw `pool` or a referenced move is itself a linked return/reversal:
        // replay to recover each move's exact individual cost while verifying against the posted snapshot.
        replayItems.push([itemId, refMoveIds]);
      }
      if (replayItems.length > 0) {
        const replayed = await computeClosedMonthMoveUnitCosts(
          ctx,
          group.month,
          group.legalEntityId,
          replayItems.map(([id]) => id),
          'monthly_weighted_average',
          closedAtOrig,
          memo,
        );
        for (const [itemId, refMoveIds] of replayItems) {
          const itemCosts = replayed.get(itemId);
          const snap = closedAtOrig.snapshots.get(itemId);
          const snapUnitCost = snap && snap.unit_cost !== null ? plain(snap.unit_cost) : null;
          for (const refMoveId of refMoveIds) {
            const exact = itemCosts?.get(refMoveId) ?? snapUnitCost;
            if (exact !== null) setCost(itemId, refMoveId, exact);
          }
        }
      }
      continue;
    }

    const perItemCosts = await computeClosedMonthMoveUnitCosts(
      ctx,
      group.month,
      group.legalEntityId,
      itemIds,
      origMethod,
      closedAtOrig,
      memo,
    );
    for (const [itemId, { refMoveIds }] of group.items) {
      const itemCosts = perItemCosts.get(itemId);
      const snap = closedAtOrig.snapshots.get(itemId);
      const snapUnitCost = snap && snap.unit_cost !== null ? plain(snap.unit_cost) : null;
      for (const refMoveId of refMoveIds) {
        const exact = itemCosts?.get(refMoveId) ?? snapUnitCost;
        if (exact !== null) setCost(itemId, refMoveId, exact);
      }
    }
  }

  if (returnTargetIds.size > 0) {
    const { rows: priorRetRows } = await sql<{
      id: string;
      item_id: string;
      legal_entity_id: string;
      return_of_move_id: string;
      quantity: string;
      move_date: string;
      month: string;
      reversed_date: string | null;
      reversed_month: string | null;
      reversed_by_id: string | null;
    }>`
      SELECT r.id::text AS id, r.item_id::text AS item_id, r.legal_entity_id::text AS legal_entity_id,
             r.return_of_move_id::text AS return_of_move_id,
             r.quantity::text AS quantity,
             r.move_date::text AS move_date,
             pg_catalog.to_char(r.move_date, 'YYYY-MM') AS month,
             v.move_date::text AS reversed_date,
             pg_catalog.to_char(v.move_date, 'YYYY-MM') AS reversed_month,
             v.id::text AS reversed_by_id
      FROM ludy_finance.stock_move r
      LEFT JOIN ludy_finance.stock_move v
        ON v.org_id = r.org_id AND v.reverses_move_id = r.id
      WHERE r.org_id = ${ctx.orgId}::uuid
        AND r.return_of_move_id = ANY (${[...returnTargetIds]}::uuid[])
        AND r.quantity > 0
      ORDER BY r.move_date ASC, r.id ASC`.execute(ctx.trx);

    if (priorRetRows.length > 0) {
      if (memo.bookCurrency === undefined) {
        memo.bookCurrency = await orgBookCurrency(ctx);
      }
      const closeScale = minorUnits(memo.bookCurrency.trim().toUpperCase());

      // Collect all surviving prior returns (and those reversed only inside the current open fold)
      // along with all prior returns/voids for fallback chronological replay.
      const survivingByTarget = new Map<
        string,
        {
          itemId: string;
          liveRows: Array<{ id: string; legalEntityId: string; month: string; quantity: string }>;
          allHistory: Array<{
            id: string;
            quantity: string;
            moveDate: string;
            reversedBeforeCutoff: boolean;
            reversedDate: string | null;
          }>;
        }
      >();
      const retEntityMonths = new Map<string, { legalEntityId: string; month: string; itemIds: Set<string> }>();

      for (const r of priorRetRows) {
        if (presentIds.has(r.id)) continue;
        const cutoff = strictlyBeforeMonth ?? minMoveMonthByItem.get(r.item_id);
        if (!cutoff || r.month >= cutoff) continue;
        const reversedBeforeCutoff = Boolean(
          r.reversed_by_id && !presentIds.has(r.reversed_by_id) && r.reversed_month && r.reversed_month < cutoff,
        );
        let entry = survivingByTarget.get(r.return_of_move_id);
        if (!entry) {
          entry = { itemId: r.item_id, liveRows: [], allHistory: [] };
          survivingByTarget.set(r.return_of_move_id, entry);
        }
        entry.allHistory.push({
          id: r.id,
          quantity: r.quantity,
          moveDate: r.move_date,
          reversedBeforeCutoff,
          reversedDate: r.reversed_date,
        });
        if (!reversedBeforeCutoff) {
          entry.liveRows.push({
            id: r.id,
            legalEntityId: r.legal_entity_id,
            month: r.month,
            quantity: r.quantity,
          });
          const key = `${r.legal_entity_id}::${r.month}`;
          let em = retEntityMonths.get(key);
          if (!em) {
            em = { legalEntityId: r.legal_entity_id, month: r.month, itemIds: new Set() };
            retEntityMonths.set(key, em);
          }
          em.itemIds.add(r.item_id);
        }
      }

      // Replay each closed month containing surviving prior returns (oldest first, memoized & snapshot-verified)
      // so each return carries its exact originally posted value even when earlier returns were voided or closed pre-#11832.
      const postedReturnUnitCost = new Map<string, string>();
      const postedReturnRecord = new Map<string, { quantity: string; value: string }>();
      const methodByEntityMonth = new Map<string, StockCostingMethod>();
      const orderedRetMonths = [...retEntityMonths.values()].sort((a, b) =>
        a.month < b.month ? -1 : a.month > b.month ? 1 : a.legalEntityId < b.legalEntityId ? -1 : a.legalEntityId > b.legalEntityId ? 1 : 0,
      );
      for (const rm of orderedRetMonths) {
        const ids = [...rm.itemIds];
        const closedAtRm = await loadClosedMemo(ctx, rm.month, rm.legalEntityId, ids, memo);
        if (closedAtRm.lastByEntity.get(rm.legalEntityId) !== rm.month) continue;
        const rmMethod = closedAtRm.methodByEntity.get(rm.legalEntityId) ?? 'monthly_weighted_average';
        methodByEntityMonth.set(`${rm.legalEntityId}::${rm.month}`, rmMethod);
        const perItemCosts = await computeClosedMonthMoveUnitCosts(
          ctx,
          rm.month,
          rm.legalEntityId,
          ids,
          rmMethod,
          closedAtRm,
          memo,
        );
        for (const [itemId, itemCosts] of perItemCosts) {
          for (const [moveId, uc] of itemCosts) {
            postedReturnUnitCost.set(moveId, uc);
          }
          const recMap = memo.closedReturnRecords.get(`${rm.legalEntityId}::${rm.month}::${itemId}`);
          if (recMap) {
            for (const [moveId, rec] of recMap) {
              postedReturnRecord.set(moveId, { quantity: rec.quantity, value: rec.value });
            }
          }
        }
      }

      for (const [origMoveId, { itemId, liveRows, allHistory }] of survivingByTarget) {
        if (liveRows.length === 0) continue;
        const unitCostStr = result.get(itemId)?.get(origMoveId);
        if (!unitCostStr) continue;
        const unitCost = money(unitCostStr);
        const origMeta = origMetaById.get(origMoveId);

        // Under monthly_weighted_average, returns occurring in the SAME closed month as the original issue
        // were netted before rounding: the month posted `round((N - k) * c)`, implying restored value
        // `round(N * c) - round((N - k) * c)` rather than `round(k * c)`.
        const sameMonthMwaRows = origMeta
          ? liveRows.filter(
              (row) =>
                row.month === origMeta.month &&
                methodByEntityMonth.get(`${row.legalEntityId}::${row.month}`) === 'monthly_weighted_average',
            )
          : [];
        const sameMonthMwaIds = new Set(sameMonthMwaRows.map((row) => row.id));
        const laterRows = liveRows.filter((row) => !sameMonthMwaIds.has(row.id));

        // Fallback chronological replay (including prior voids) when any surviving return lacks a snapshot-verified posted cost.
        const allPostedKnown = laterRows.every((row) => postedReturnUnitCost.has(row.id));
        const fallbackValByMoveId = new Map<string, ReturnType<typeof money>>();
        if (!allPostedKnown) {
          type HistEvent = { date: string; prio: number; id: string; kind: 'ret' | 'void'; qty: ReturnType<typeof money> };
          const events: HistEvent[] = [];
          for (const h of allHistory) {
            const q = money(h.quantity);
            events.push({ date: h.moveDate, prio: 1, id: h.id, kind: 'ret', qty: q });
            if (h.reversedBeforeCutoff && h.reversedDate) {
              events.push({ date: h.reversedDate, prio: 0, id: h.id, kind: 'void', qty: q });
            }
          }
          events.sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1) : a.prio !== b.prio ? a.prio - b.prio : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          let histCumQty = money(0);
          let histCumVal = money(0);
          for (const ev of events) {
            if (ev.kind === 'ret') {
              histCumQty = histCumQty.plus(ev.qty);
              const target = histCumQty.times(unitCost).toDecimalPlaces(closeScale);
              const val = Decimal.max(money(0), target.minus(histCumVal));
              histCumVal = histCumVal.plus(val);
              fallbackValByMoveId.set(ev.id, val);
            } else {
              const prevVal = fallbackValByMoveId.get(ev.id) ?? money(0);
              histCumQty = Decimal.max(money(0), histCumQty.minus(ev.qty));
              histCumVal = Decimal.max(money(0), histCumVal.minus(prevVal));
              fallbackValByMoveId.delete(ev.id);
            }
          }
        }

        let cumQty = money(0);
        let cumVal = money(0);
        const priorMoves: Array<{ moveId: string; quantity: string; value: string }> = [];
        if (sameMonthMwaRows.length > 0 && origMeta) {
          const origQty = money(origMeta.quantity).negated();
          const laterVoidedSameMonth = allHistory.filter(
            (h) =>
              h.reversedBeforeCutoff &&
              h.moveDate.slice(0, 7) === origMeta.month &&
              h.reversedDate !== null &&
              h.reversedDate.slice(0, 7) > origMeta.month,
          );
          const kSurviving = sameMonthMwaRows.reduce((sum, row) => sum.plus(money(row.quantity)), money(0));
          const kLaterVoided = laterVoidedSameMonth.reduce((sum, h) => sum.plus(money(h.quantity)), money(0));
          const kMonth = kSurviving.plus(kLaterVoided);
          const impliedMonthTotal = Decimal.max(
            money(0),
            origQty.times(unitCost).toDecimalPlaces(closeScale).minus(origQty.minus(kMonth).times(unitCost).toDecimalPlaces(closeScale)),
          );
          const laterVoidedVal = laterVoidedSameMonth.reduce(
            (sum, h) => sum.plus(money(h.quantity).times(unitCost).toDecimalPlaces(closeScale)),
            money(0),
          );
          const impliedTotal = Decimal.max(money(0), impliedMonthTotal.minus(laterVoidedVal));
          let runQty = money(0);
          let runVal = money(0);
          for (const row of sameMonthMwaRows) {
            const q = money(row.quantity);
            runQty = runQty.plus(q);
            const target = runQty.equals(kSurviving)
              ? impliedTotal
              : runQty.times(impliedTotal).dividedBy(kSurviving).toDecimalPlaces(closeScale);
            const val = Decimal.max(money(0), target.minus(runVal));
            runVal = runVal.plus(val);
            cumQty = cumQty.plus(q);
            cumVal = cumVal.plus(val);
            priorMoves.push({ moveId: row.id, quantity: plain(q.toFixed()), value: plain(val.toFixed()) });
          }
        }
        for (const row of laterRows) {
          const postedRec = postedReturnRecord.get(row.id);
          if (postedRec) {
            const q = money(postedRec.quantity);
            const val = money(postedRec.value);
            cumQty = cumQty.plus(q);
            cumVal = cumVal.plus(val);
            priorMoves.push({ moveId: row.id, quantity: plain(q.toFixed()), value: plain(val.toFixed()) });
            continue;
          }
          const q = money(row.quantity);
          const postedUc = postedReturnUnitCost.get(row.id);
          const val =
            postedUc !== undefined
              ? q.times(money(postedUc)).toDecimalPlaces(closeScale)
              : (fallbackValByMoveId.get(row.id) ?? q.times(unitCost).toDecimalPlaces(closeScale));
          cumQty = cumQty.plus(q);
          cumVal = cumVal.plus(val);
          priorMoves.push({ moveId: row.id, quantity: plain(q.toFixed()), value: plain(val.toFixed()) });
        }
        if (cumQty.greaterThan(0)) {
          let itemBucket = returnsByItem.get(itemId);
          if (!itemBucket) {
            itemBucket = new Map();
            returnsByItem.set(itemId, itemBucket);
          }
          itemBucket.set(origMoveId, {
            returnedQuantity: plain(cumQty.toFixed()),
            returnedValue: plain(cumVal.toFixed()),
            priorMoves,
          });
        }
      }
    }
  }

  return { unitCostsByItem: result, returnsByItem };
}

// Resolves closed-period unit costs and cumulative prior returns for prior-period moves referenced by
// `return_of_move_id` or `reverses_move_id` on unvalued moves in `moves` (#11700, #11832).
export async function resolvePriorMoveContext(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  moves: readonly StockCostMoveRow[],
  bookCurrency?: string | undefined,
): Promise<PriorMoveContext> {
  return resolvePriorMoveContextInternal(ctx, moves, createPriorCostMemo(bookCurrency));
}

// An item's figures and per-move unit costs for `month`: what the close stored when its entity closed that month, else the months folded from the balance
// (and FIFO layers when method === 'fifo') of the entity's last closed month before it, else every move folded from the first. `closed` is true for the first.
function figuresWithMoveCostsOf(
  moves: readonly StockCostMoveRow[],
  month: string,
  itemId: string,
  entityId: string,
  closed: ClosedMonths,
  method: StockCostingMethod = 'monthly_weighted_average',
  priorMoveUnitCosts?: ReadonlyMap<string, string> | undefined,
  priorMoveReturns?: ReadonlyMap<string, PriorMoveReturnState> | undefined,
): { figures: MonthFigures | null; closed: boolean; moveUnitCosts: Map<string, string> } {
  const last = closed.lastByEntity.get(entityId);
  const priorOpt = {
    ...(priorMoveUnitCosts && priorMoveUnitCosts.size > 0 ? { priorMoveUnitCosts } : {}),
    ...(priorMoveReturns && priorMoveReturns.size > 0 ? { priorMoveReturns } : {}),
  };
  if (last === undefined) {
    const res = monthFiguresWithMoveCosts(moves.map(costOf), month, { method, ...priorOpt });
    return { figures: res?.figures ?? null, closed: false, moveUnitCosts: res?.moveUnitCosts ?? new Map() };
  }
  const snapshot = closed.snapshots.get(itemId);
  if (last === month) return { figures: snapshot ? fromSnapshot(snapshot) : null, closed: true, moveUnitCosts: new Map() };
  const after = `${nextMonth(last)}-01`;
  const opening: OpeningBalance = snapshot ? { quantity: snapshot.closing_quantity, value: snapshot.closing_value } : { quantity: '0', value: '0' };
  const openingLayers = method === 'fifo' ? closed.layers.get(itemId) : undefined;
  const res = monthFiguresWithMoveCosts(moves.filter((m) => m.move_date >= after).map(costOf), month, {
    opening,
    method,
    ...(openingLayers ? { openingLayers } : {}),
    ...priorOpt,
  });
  return {
    figures: res?.figures ?? null,
    closed: false,
    moveUnitCosts: res?.moveUnitCosts ?? new Map(),
  };
}

export function figuresOf(
  moves: readonly StockCostMoveRow[],
  month: string,
  itemId: string,
  entityId: string,
  closed: ClosedMonths,
  method: StockCostingMethod = 'monthly_weighted_average',
  priorMoveUnitCosts?: ReadonlyMap<string, string> | undefined,
  priorMoveReturns?: ReadonlyMap<string, PriorMoveReturnState> | undefined,
): { figures: MonthFigures | null; closed: boolean } {
  const { figures, closed: isClosed } = figuresWithMoveCostsOf(
    moves,
    month,
    itemId,
    entityId,
    closed,
    method,
    priorMoveUnitCosts,
    priorMoveReturns,
  );
  return { figures, closed: isClosed };
}

// The report rows of one month: every item of the org (of one entity, or of every entity the caller sees), as finance.stock.report answers them.
// When `warehouseId` is given, quantities are scoped to that warehouse (with legacy NULL rows resolved to the default warehouse) and valued at the entity's unit cost (entity-wide costing).
// Shared with the quarter summary (#5183), which sums the closing values.
export async function stockReportRows(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  month: string,
  legalEntityId: string | undefined,
  warehouseId?: string | undefined,
): Promise<StockReportRow[]> {
  const resolvedLegalEntityId = legalEntityId ? await resolveLegalEntity(ctx, legalEntityId) : undefined;
  const wh = warehouseId ? await loadWarehouseForRead(ctx, warehouseId, resolvedLegalEntityId) : null;
  const effectiveEntityId = resolvedLegalEntityId ?? wh?.legalEntityId;
  const items = await ctx.trx
    .selectFrom('ludy_finance.stock_item')
    .select(['id', 'legal_entity_id', 'code', 'name', 'unit', 'active'])
    .where('org_id', '=', ctx.orgId)
    .$if(effectiveEntityId !== undefined, (qb) => qb.where('legal_entity_id', '=', effectiveEntityId as string))
    .orderBy('code')
    .execute();
  const entityIds = [...new Set(items.map((i) => i.legal_entity_id))];
  const closed = await closedMonths(ctx, month, effectiveEntityId);
  // Warehouse-scoped reports need moves before `month` to sum per-warehouse opening quantities (snapshots are entity-wide).
  let from: string | undefined;
  if (!wh) {
    if (effectiveEntityId !== undefined) {
      const last = closed.lastByEntity.get(effectiveEntityId);
      if (last !== undefined) from = `${nextMonth(last)}-01`;
    } else if (entityIds.length > 0 && entityIds.every((id) => closed.lastByEntity.has(id))) {
      const minLast = entityIds.map((id) => closed.lastByEntity.get(id)!).sort()[0]!;
      from = `${nextMonth(minLast)}-01`;
    }
  }
  const moves = items.length === 0 ? [] : await movesUpTo(ctx, month, { legalEntityId: effectiveEntityId, ...(from ? { from } : {}) });
  const fiscalYear = Number(month.slice(0, 4));
  const methodsByEntity = await readStockCostingMethodsForYear(ctx, entityIds, fiscalYear);
  const byItem = new Map<string, StockCostMoveRow[]>();
  const openMovesForPrior: StockCostMoveRow[] = [];
  const entityByItemId = new Map(items.map((i) => [i.id, i.legal_entity_id]));
  for (const move of moves) {
    const bucket = byItem.get(move.item_id);
    if (bucket) bucket.push(move);
    else byItem.set(move.item_id, [move]);
    const entityId = entityByItemId.get(move.item_id);
    const lastClosed = entityId ? closed.lastByEntity.get(entityId) : undefined;
    if (lastClosed !== undefined && lastClosed !== month && move.move_date >= `${nextMonth(lastClosed)}-01`) {
      openMovesForPrior.push(move);
    }
  }
  const priorCtx = await resolvePriorMoveContext(ctx, openMovesForPrior);
  const start = `${month}-01`;
  const rows: StockReportRow[] = [];
  for (const item of items) {
    const own = byItem.get(item.id) ?? [];
    const policyMethod: StockCostingMethod = methodsByEntity.get(item.legal_entity_id) ?? 'monthly_weighted_average';
    const { figures, closed: isClosed } = figuresOf(
      own,
      month,
      item.id,
      item.legal_entity_id,
      closed,
      policyMethod,
      priorCtx.unitCostsByItem.get(item.id),
      priorCtx.returnsByItem.get(item.id),
    );
    const costingMethod: StockCostingMethod = isClosed ? (closed.methodByEntity.get(item.legal_entity_id) ?? policyMethod) : policyMethod;
    if (wh) {
      const whMoves = own.filter((m) => (wh.isDefault ? m.warehouse_id === wh.id || m.warehouse_id === null : m.warehouse_id === wh.id));
      if (whMoves.length === 0 && !item.active) continue;
      let openQty = money('0');
      let inQty = money('0');
      let outQty = money('0');
      for (const m of whMoves) {
        const q = money(m.quantity);
        if (m.move_date < start) {
          openQty = openQty.plus(q);
        } else if (q.greaterThan(0)) {
          inQty = inQty.plus(q);
        } else {
          outQty = outQty.plus(q.negated());
        }
      }
      const closeQty = openQty.plus(inQty).minus(outQty);
      const scale = isClosed ? 0 : 4;
      const unitCost = figures?.unitCost ?? null;
      const valOf = (qty: ReturnType<typeof money>) => (unitCost === null ? '0' : plain(qty.times(money(unitCost)).toDecimalPlaces(scale).toFixed()));
      rows.push({
        itemId: item.id,
        legalEntityId: item.legal_entity_id,
        code: item.code,
        name: item.name,
        unit: item.unit,
        openingQuantity: plainQuantity(openQty.toFixed()),
        openingValue: valOf(openQty),
        inQuantity: plainQuantity(inQty.toFixed()),
        inValue: valOf(inQty),
        outQuantity: plainQuantity(outQty.toFixed()),
        outValue: valOf(outQty),
        closingQuantity: plainQuantity(closeQty.toFixed()),
        closingValue: valOf(closeQty),
        unitCost,
        closed: isClosed,
        costingMethod,
      });
      continue;
    }
    // An item with no move and not in use has nothing to report; one a closed month stored is reported as it was stored.
    if (own.length === 0 && !item.active && figures === null) continue;
    const zero = '0';
    rows.push({
      itemId: item.id,
      legalEntityId: item.legal_entity_id,
      code: item.code,
      name: item.name,
      unit: item.unit,
      openingQuantity: figures?.openingQuantity ?? zero,
      openingValue: figures?.openingValue ?? zero,
      inQuantity: figures?.inQuantity ?? zero,
      inValue: figures?.inValue ?? zero,
      outQuantity: figures?.outQuantity ?? zero,
      outValue: figures?.outValue ?? zero,
      closingQuantity: figures?.closingQuantity ?? zero,
      closingValue: figures?.closingValue ?? zero,
      unitCost: figures?.unitCost ?? null,
      closed: isClosed,
      costingMethod,
    });
  }
  return rows;
}

export const stockReport = defineQuery({
  name: 'finance.stock.report',
  input: zStockReportInput,
  access: ALL,
  handler: (ctx, input): Promise<StockReportRow[]> => stockReportRows(ctx, input.month, input.legalEntityId, input.warehouseId),
});

export const stockCard = defineQuery({
  name: 'finance.stock.card',
  input: zStockCardInput,
  access: ALL,
  handler: async (ctx, input): Promise<StockCard> => {
    const item = await ctx.trx
      .selectFrom('ludy_finance.stock_item')
      .select(['id', 'legal_entity_id', 'code', 'name', 'unit'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .executeTakeFirst();
    if (!item) throw new DomainError('STOCK_ITEM_NOT_FOUND', 404, 'Không tìm thấy mặt hàng này');
    const wh = input.warehouseId ? await loadWarehouseForRead(ctx, input.warehouseId, item.legal_entity_id) : null;
    const closed = await closedMonths(ctx, input.month, item.legal_entity_id, [item.id]);
    const last = closed.lastByEntity.get(item.legal_entity_id);
    // When `month` itself is closed, the card still lists moves within `month`; warehouse-scoped cards need prior moves for per-warehouse opening quantity.
    const from = wh ? undefined : last === undefined ? undefined : last === input.month ? `${input.month}-01` : `${nextMonth(last)}-01`;
    const moves = await movesUpTo(ctx, input.month, { itemId: item.id, ...(from ? { from } : {}) });
    const policyMethod = await readStockCostingMethod(ctx, item.legal_entity_id, Number(input.month.slice(0, 4)));
    const openSlice =
      last !== undefined && last !== input.month
        ? moves.filter((m) => m.move_date >= `${nextMonth(last)}-01`)
        : [];
    const priorCtx = await resolvePriorMoveContext(ctx, openSlice);
    const { figures, closed: isClosed, moveUnitCosts: openMoveUnitCosts } = figuresWithMoveCostsOf(
      moves,
      input.month,
      item.id,
      item.legal_entity_id,
      closed,
      policyMethod,
      priorCtx.unitCostsByItem.get(item.id),
      priorCtx.returnsByItem.get(item.id),
    );
    const costingMethod: StockCostingMethod = isClosed ? (closed.methodByEntity.get(item.legal_entity_id) ?? policyMethod) : policyMethod;
    const start = `${input.month}-01`;
    const scopedMoves = wh ? moves.filter((m) => (wh.isDefault ? m.warehouse_id === wh.id || m.warehouse_id === null : m.warehouse_id === wh.id)) : moves;
    const openingQuantity = wh
      ? plainQuantity(scopedMoves.filter((m) => m.move_date < start).reduce((sum, m) => sum.plus(money(m.quantity)), money('0')).toFixed())
      : (figures?.openingQuantity ?? '0');
    const inMonth = scopedMoves.filter((m) => m.move_date >= start);
    const hasUnvaluedInMonth = inMonth.some((m) => m.value === null && !m.is_transfer_move);

    let moveUnitCosts = openMoveUnitCosts;
    if (isClosed && hasUnvaluedInMonth) {
      const needsClosedReplay =
        costingMethod !== 'monthly_weighted_average' ||
        inMonth.some(
          (m) =>
            m.value === null &&
            !m.is_transfer_move &&
            (money(m.quantity).greaterThan(0)
              ? m.return_of_move_id !== null || m.reverses_move_id !== null
              : m.reverses_move_id !== null),
        );
      if (needsClosedReplay) {
        // Replay and verify against the posted snapshot so closed cards (including weighted-average
        // months with cross-period linked returns) only show per-move costs that match posted GL figures.
        const memo = createPriorCostMemo();
        const closedCosts = await computeClosedMonthMoveUnitCosts(
          ctx,
          input.month,
          item.legal_entity_id,
          [item.id],
          costingMethod,
          closed,
          memo,
        );
        moveUnitCosts = closedCosts.get(item.id) ?? new Map();
      }
    }

    let balance = money(openingQuantity);
    const card = inMonth.map((m) => {
      balance = balance.plus(money(m.quantity));
      let moveUnitCost: string | null = null;
      if (m.value === null && !m.is_transfer_move) {
        const rawCost = moveUnitCosts.get(m.id);
        if (rawCost !== undefined) {
          moveUnitCost = formatDisplayUnitCost(rawCost);
        } else if (isClosed) {
          moveUnitCost = figures?.unitCost ?? null;
        }
      }
      return {
        id: m.id,
        date: m.move_date,
        source: m.source_type,
        quantity: plainQuantity(m.quantity),
        value: m.value === null ? null : money(m.value).toFixed(),
        unitCost: moveUnitCost,
        balance: plainQuantity(balance.toFixed()),
        documentId: m.document_id,
        lineNo: m.line_no,
        isOpening: m.is_opening,
      };
    });
    const closingQuantity = wh ? plainQuantity(balance.toFixed()) : (figures?.closingQuantity ?? '0');
    return {
      item: { id: item.id, legalEntityId: item.legal_entity_id, code: item.code, name: item.name, unit: item.unit },
      month: input.month,
      openingQuantity,
      closingQuantity,
      unitCost: figures?.unitCost ?? null,
      provisional: !isClosed,
      costingMethod,
      moves: card,
    };
  },
});

export const stockPeriods = defineQuery({
  name: 'finance.stock.periods',
  input: zStockPeriodsInput,
  access: ALL,
  handler: async (ctx, input): Promise<StockPeriod[]> => {
    const legalEntityId = input.legalEntityId ? await resolveLegalEntity(ctx, input.legalEntityId) : undefined;
    const { rows } = await sql<{
      id: string;
      legal_entity_id: string;
      month: string;
      total_cost: string;
      voucher_id: string | null;
      closed_at: Date | string;
      costing_method: StockCostingMethod;
    }>`
      SELECT p.id::text AS id, p.legal_entity_id::text AS legal_entity_id, pg_catalog.to_char(p.period_month, 'YYYY-MM') AS month, p.total_cost::text AS total_cost,
             p.voucher_id::text AS voucher_id, p.closed_at, p.costing_method
      FROM ludy_finance.stock_period p
      WHERE p.org_id = ${ctx.orgId}::uuid AND (${legalEntityId ?? null}::uuid IS NULL OR p.legal_entity_id = ${legalEntityId ?? null}::uuid)
      ORDER BY p.period_month DESC, p.id`.execute(ctx.trx);
    return rows.map((r) => ({
      id: r.id,
      legalEntityId: r.legal_entity_id,
      month: r.month,
      totalCost: plain(r.total_cost),
      voucherId: r.voucher_id,
      closedAt: new Date(r.closed_at).toISOString(),
      costingMethod: r.costing_method,
    }));
  },
});

export const stockReportQueries = [stockReport, stockCard, stockPeriods];
