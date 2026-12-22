// SPDX-License-Identifier: AGPL-3.0-only
// The cost of stock, by calendar month (#2513, #7039, Refs #2525, #2499): supports monthly weighted average (default), moving average, and FIFO,
// with every figure a decimal string made by decimal.js and none a JS number. Pure: it reads moves, it writes nothing.
// - A move that brings value in carries it: a purchase line's amount (and the negative of it for the reversal of such a move), opening stock, or a valued count.
// - Everything else (a sale's stock-out, the reversal of one, a sale return, an unvalued manual move) carries no value and is priced by the chosen method.
// - Internal transfers (`sourceType === 'transfer'`) net to zero across the legal entity and are excluded from entity-wide costing.
// - Accounting identity: openingValue + inValue - outValue === closingValue holds identically for every method and scale.
import { Decimal, money } from '@ludy/l10n-vn';
import type { StockCostingMethod } from '@ludy/kernel-contract';

type Dec = InstanceType<typeof Decimal>;

export interface CostMove {
  // Optional move id for deterministic same-day tie-breaking, FIFO source tracking, and sale_return linking.
  id?: string | undefined;
  // YYYY-MM-DD, the move's date.
  date: string;
  // Signed decimal string.
  quantity: string;
  // The value that comes in with the move (a decimal string, negative for a reversal of a valued move), or null for an unvalued move.
  value: string | null;
  // Optional source type; 'transfer' moves are excluded from entity-wide costing.
  sourceType?: string | undefined;
  // Optional reference to the move this reversal undoes (used to match purchase reversals to FIFO layers or sale reversals to their original cost).
  reversesMoveId?: string | null | undefined;
  // Optional reference to the original sale move for a sale_return (used to price returns at the original sale's computed unit cost).
  returnOfMoveId?: string | null | undefined;
}

export interface FifoLayer {
  sourceDate: string;
  sourceMoveId: string | null;
  remainingQuantity: string;
  unitCost: string;
  remainingValue: string;
}

export interface MonthFigures {
  // YYYY-MM.
  month: string;
  openingQuantity: string;
  openingValue: string;
  inQuantity: string;
  inValue: string;
  outQuantity: string;
  outValue: string;
  closingQuantity: string;
  closingValue: string;
  // Unit cost to six decimals, or null when there is no cost basis to price moves.
  unitCost: string | null;
}

export interface MonthFiguresResult {
  figures: MonthFigures;
  // Remaining positive FIFO cost layers at month end (empty for weighted average and moving average).
  layers: FifoLayer[];
  // True when an unvalued move in the month had no cost basis available to price it.
  unpricedMove: boolean;
}

export interface MonthFiguresWithMoveCostsResult extends MonthFiguresResult {
  // Computed unit cost (to 6 decimals) keyed by move id for unvalued moves priced during the fold.
  moveUnitCosts: Map<string, string>;
  // Exact restored quantity and value per return move id recorded during the fold.
  returnMoveRecords?: Map<string, { linkedId: string; quantity: string; value: string }>;
}

const plain = (value: { toFixed(): string }): string => {
  const text = value.toFixed();
  return text === '-0' ? '0' : text;
};
const monthOf = (date: string): string => date.slice(0, 7);

// The month after `month` (YYYY-MM).
export function nextMonth(month: string): string {
  const [year, m] = month.split('-').map(Number) as [number, number];
  return m === 12 ? `${year + 1}-01` : `${year}-${String(m + 1).padStart(2, '0')}`;
}

// The month before `month` (YYYY-MM).
export function previousMonth(month: string): string {
  const [year, m] = month.split('-').map(Number) as [number, number];
  return m === 1 ? `${year - 1}-12` : `${year}-${String(m - 1).padStart(2, '0')}`;
}

type Balance = { quantity: Dec; value: Dec };

interface InternalLayer {
  sourceDate: string;
  sourceMoveId: string | null;
  qty: Dec;
  unitCost: Dec;
  val: Dec;
}

// What a closed month left to the months after it: the quantity and the value on hand at its end.
export interface OpeningBalance {
  quantity: string;
  value: string;
}

// Net cumulative quantity and value already returned against an outbound move in closed periods
// prior to a fold, with optional per-return-move breakdown for reversals in the open period.
export interface PriorMoveReturnState {
  returnedQuantity: string;
  returnedValue: string;
  priorMoves?: ReadonlyArray<{ moveId: string; quantity: string; value: string }> | undefined;
}

// How a month is folded. `scale` is the decimal places what leaves is valued to: four for the provisional figures, none for a close, which posts whole dong. `opening` is the
// balance a month starts from when the moves before it are a closed month's, which is no longer folded.
export interface FoldOptions {
  scale?: number;
  opening?: OpeningBalance;
  method?: StockCostingMethod;
  openingLayers?: readonly FifoLayer[];
  // Known unit costs of moves from already-closed prior periods (keyed by move id).
  // Used to price cross-period returns (sale_return, manual_return) and reversals even when the
  // prior closed period ended with zero remaining stock.
  priorMoveUnitCosts?: ReadonlyMap<string, string>;
  // Net cumulative quantity and value already returned in closed periods prior to this fold,
  // keyed by original outbound move id. Ensures multi-step partial returns against a closed-period
  // issue allocate rounding remainders accurately without exceeding the original issued cost.
  priorMoveReturns?: ReadonlyMap<string, PriorMoveReturnState>;
  // Internal replay compatibility: when true, uses legacy per-return independent rounding
  // (`qty * unitCost` rounded per move) to reproduce snapshots closed before #11832.
  legacyPerReturnRounding?: boolean;
}

// Same-day deterministic priority: valued receipts before valued adjustments/reversals, then unvalued reversals of prior-day returns,
// then unvalued returns of prior-day moves, then unvalued issues. Unvalued returns/reversals targeting a same-day unvalued move are
// spliced immediately after their target move so same-day sell -> void -> resell and return -> void sequences remain order-independent.
function sameDayPriority(move: CostMove, legacyPriority = false): number {
  const qty = money(move.quantity);
  if (move.value !== null) return qty.greaterThan(0) ? 0 : 1;
  if (!legacyPriority && qty.lessThan(0) && move.reversesMoveId) return 2;
  return qty.greaterThan(0) ? (legacyPriority ? 2 : 3) : legacyPriority ? 3 : 4;
}

function sortMovesForMonth(moves: readonly CostMove[], legacyPriority = false): CostMove[] {
  const sameDayUnvaluedKeys = new Set<string>();
  for (const move of moves) {
    if (move.value === null && move.id) {
      sameDayUnvaluedKeys.add(`${move.date}::${move.id}`);
    }
  }
  const baseEntries: Array<{ move: CostMove; index: number }> = [];
  const linkedByTarget = new Map<string, Array<{ move: CostMove; index: number }>>();
  for (let index = 0; index < moves.length; index += 1) {
    const move = moves[index]!;
    if (move.value === null) {
      const qty = money(move.quantity);
      const linkedId = qty.greaterThan(0)
        ? (move.returnOfMoveId ?? move.reversesMoveId ?? null)
        : (move.reversesMoveId ?? null);
      const targetKey = linkedId && linkedId !== move.id ? `${move.date}::${linkedId}` : null;
      if (targetKey && sameDayUnvaluedKeys.has(targetKey)) {
        const bucket = linkedByTarget.get(targetKey);
        if (bucket) bucket.push({ move, index });
        else linkedByTarget.set(targetKey, [{ move, index }]);
        continue;
      }
    }
    baseEntries.push({ move, index });
  }
  const cmp = (a: { move: CostMove; index: number }, b: { move: CostMove; index: number }) => {
    if (a.move.date !== b.move.date) return a.move.date < b.move.date ? -1 : 1;
    const pa = sameDayPriority(a.move, legacyPriority);
    const pb = sameDayPriority(b.move, legacyPriority);
    if (pa !== pb) return pa - pb;
    const ia = a.move.id ?? '';
    const ib = b.move.id ?? '';
    if (ia !== ib) return ia < ib ? -1 : 1;
    return a.index - b.index;
  };
  baseEntries.sort(cmp);
  const out: CostMove[] = [];
  const emitted = new Set<number>();
  const emitWithAttached = (entry: { move: CostMove; index: number }) => {
    if (emitted.has(entry.index)) return;
    emitted.add(entry.index);
    out.push(entry.move);
    if (entry.move.id) {
      const attached = linkedByTarget.get(`${entry.move.date}::${entry.move.id}`);
      if (attached) {
        attached.sort(cmp);
        for (const a of attached) emitWithAttached(a);
      }
    }
  };
  for (const entry of baseEntries) {
    emitWithAttached(entry);
  }
  // Defensive: if a malformed cyclic same-day link ever existed, emit remaining entries deterministically.
  if (out.length < moves.length) {
    const remaining: Array<{ move: CostMove; index: number }> = [];
    for (const bucket of linkedByTarget.values()) {
      for (const entry of bucket) {
        if (!emitted.has(entry.index)) remaining.push(entry);
      }
    }
    remaining.sort(cmp);
    for (const entry of remaining) emitWithAttached(entry);
  }
  return out;
}

function serializeLayers(layers: readonly InternalLayer[]): FifoLayer[] {
  return layers
    .filter((l) => l.qty.greaterThan(0))
    .map((l) => ({
      sourceDate: l.sourceDate,
      sourceMoveId: l.sourceMoveId,
      remainingQuantity: plain(l.qty),
      unitCost: plain(l.unitCost.toDecimalPlaces(10)),
      remainingValue: plain(l.val.toDecimalPlaces(4)),
    }));
}

function seedMoveUnitCosts(prior?: ReadonlyMap<string, string>): Map<string, Dec> {
  const map = new Map<string, Dec>();
  if (!prior) return map;
  for (const [id, raw] of prior) {
    const dec = money(raw);
    if (dec.isFinite() && dec.greaterThanOrEqualTo(0)) {
      map.set(id, dec);
    }
  }
  return map;
}

interface LinkedReturnState {
  qty: Dec;
  val: Dec;
}

interface ReturnRecord {
  linkedId: string;
  qty: Dec;
  val: Dec;
}

interface ReturnTracking {
  byTarget: Map<string, LinkedReturnState>;
  byReturnMove: Map<string, ReturnRecord>;
}

function seedReturnTracking(prior?: ReadonlyMap<string, PriorMoveReturnState>): ReturnTracking {
  const byTarget = new Map<string, LinkedReturnState>();
  const byReturnMove = new Map<string, ReturnRecord>();
  if (prior) {
    for (const [id, state] of prior) {
      const qty = money(state.returnedQuantity);
      const val = money(state.returnedValue);
      if (qty.isFinite() && val.isFinite() && qty.greaterThan(0) && val.greaterThanOrEqualTo(0)) {
        byTarget.set(id, { qty, val });
        if (state.priorMoves) {
          for (const pm of state.priorMoves) {
            const pQty = money(pm.quantity);
            const pVal = money(pm.value);
            if (pQty.isFinite() && pVal.isFinite() && pQty.greaterThan(0) && pVal.greaterThanOrEqualTo(0)) {
              byReturnMove.set(pm.moveId, { linkedId: id, qty: pQty, val: pVal });
            }
          }
        }
      }
    }
  }
  return { byTarget, byReturnMove };
}

function priceLinkedReturn(
  tracking: ReturnTracking,
  linkedId: string,
  moveId: string | undefined,
  qty: Dec,
  unitCost: Dec,
  scale: number,
): Dec {
  const prev = tracking.byTarget.get(linkedId) ?? { qty: money(0), val: money(0) };
  const newCumQty = prev.qty.plus(qty);
  const targetCumVal = newCumQty.times(unitCost).toDecimalPlaces(scale);
  const returnVal = Decimal.max(money(0), targetCumVal.minus(prev.val));
  tracking.byTarget.set(linkedId, { qty: newCumQty, val: prev.val.plus(returnVal) });
  if (moveId) {
    tracking.byReturnMove.set(moveId, { linkedId, qty, val: returnVal });
  }
  return returnVal;
}

function undoLinkedReturn(tracking: ReturnTracking, reversedMoveId: string, reversedQty: Dec): void {
  const rec = tracking.byReturnMove.get(reversedMoveId);
  if (!rec) return;
  const deductQty = Decimal.min(rec.qty, reversedQty);
  const deductVal = deductQty.equals(rec.qty)
    ? rec.val
    : rec.qty.greaterThan(0)
      ? rec.val.times(deductQty).dividedBy(rec.qty)
      : money(0);
  const state = tracking.byTarget.get(rec.linkedId);
  if (state) {
    const nextQty = Decimal.max(money(0), state.qty.minus(deductQty));
    const nextVal = Decimal.max(money(0), state.val.minus(deductVal));
    if (nextQty.isZero()) {
      tracking.byTarget.delete(rec.linkedId);
    } else {
      tracking.byTarget.set(rec.linkedId, { qty: nextQty, val: nextVal });
    }
  }
  if (reversedQty.greaterThanOrEqualTo(rec.qty)) {
    tracking.byReturnMove.delete(reversedMoveId);
  } else {
    rec.qty = rec.qty.minus(deductQty);
    rec.val = Decimal.max(money(0), rec.val.minus(deductVal));
  }
}

function serializeReturnMoveRecords(
  map: ReadonlyMap<string, ReturnRecord>,
): Map<string, { linkedId: string; quantity: string; value: string }> {
  const out = new Map<string, { linkedId: string; quantity: string; value: string }>();
  for (const [id, rec] of map) {
    out.set(id, { linkedId: rec.linkedId, quantity: plain(rec.qty), value: plain(rec.val) });
  }
  return out;
}

function serializeMoveUnitCosts(map: ReadonlyMap<string, Dec>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [id, cost] of map) {
    out.set(id, plain(cost));
  }
  return out;
}

// Monthly weighted average: exact existing behavior when no cross-period linked return is present;
// when cross-period linked returns have known prior costs, prices them consistently at their original
// cost (both before and after any stock count) and averages remaining unvalued moves over the effective pool.
function foldMonthWeightedAverage(
  opening: Balance,
  month: string,
  moves: readonly CostMove[],
  scale: number,
  moveUnitCosts: Map<string, Dec>,
  returnTracking: ReturnTracking,
  legacyPerReturnRounding = false,
): { figures: MonthFigures; closing: Balance; layers: InternalLayer[]; unpricedMove: boolean } {
  let valuedQuantity = money(0);
  let valuedValue = money(0);
  let unvaluedQuantity = money(0);
  let total = money(0);
  let hasUnvalued = false;
  let nonCountPoolQty = opening.quantity;
  let nonCountPoolVal = opening.value;
  let countMoveCount = 0;
  const sameMonthOutboundIds = new Set<string>();
  for (const move of moves) {
    const quantity = money(move.quantity);
    total = total.plus(quantity);
    if (move.value === null) {
      hasUnvalued = true;
      unvaluedQuantity = unvaluedQuantity.plus(quantity);
      if (move.id && quantity.lessThan(0)) {
        sameMonthOutboundIds.add(move.id);
      }
    } else {
      valuedQuantity = valuedQuantity.plus(quantity);
      valuedValue = valuedValue.plus(money(move.value));
      if (move.sourceType === 'count') {
        countMoveCount += 1;
      } else {
        nonCountPoolQty = nonCountPoolQty.plus(quantity);
        nonCountPoolVal = nonCountPoolVal.plus(money(move.value));
      }
    }
  }
  const pool = opening.quantity.plus(valuedQuantity);
  const average = pool.greaterThan(0) ? opening.value.plus(valuedValue).dividedBy(pool) : null;
  const outQuantity = unvaluedQuantity.negated();

  // Check for cross-period linked positive returns (and reversals of linked returns) with known
  // original costs in `moveUnitCosts`. Using one unified basis whether or not a count exists ensures
  // `stock-count.ts` bookFigures and `stock-close.ts` always agree, and voiding a linked return nets to 0.
  if (hasUnvalued && moveUnitCosts.size > 0) {
    let linkedReturnQty = money(0);
    let linkedReturnVal = money(0);
    let linkedReturnCount = 0;
    let hasUnlinkedPositive = false;
    const linkedReturnCostById = new Map<string, Dec>();
    const sameMonthLinkedReturnIds = new Set<string>();
    const sameMonthVoidedReturnIds = new Set<string>();
    for (const move of moves) {
      if (move.value !== null || !move.id) continue;
      const qty = money(move.quantity);
      if (qty.greaterThan(0)) {
        const linkedId = move.returnOfMoveId ?? move.reversesMoveId ?? null;
        if (linkedId && moveUnitCosts.has(linkedId)) {
          sameMonthLinkedReturnIds.add(move.id);
        }
      }
    }
    for (const move of moves) {
      if (move.value !== null) continue;
      const qty = money(move.quantity);
      if (qty.lessThan(0) && move.reversesMoveId && sameMonthLinkedReturnIds.has(move.reversesMoveId)) {
        sameMonthVoidedReturnIds.add(move.reversesMoveId);
      }
    }

    const monthLinkedReturns = new Map<
      string,
      { qty: Dec; unitCost: Dec; moves: Array<{ id: string; qty: Dec }> }
    >();
    const cancelledReturnCostById = new Map<string, Dec>();
    for (const move of moves) {
      if (move.value !== null) continue;
      const qty = money(move.quantity);
      if (qty.greaterThan(0)) {
        const linkedId = move.returnOfMoveId ?? move.reversesMoveId ?? null;
        const linkedCost = linkedId ? (moveUnitCosts.get(linkedId) ?? null) : null;
        if (linkedId && linkedCost !== null) {
          if (move.id && sameMonthVoidedReturnIds.has(move.id)) {
            // Same-month return immediately voided in the same month: nets strictly to 0.
            linkedReturnQty = linkedReturnQty.plus(qty);
            linkedReturnVal = linkedReturnVal.plus(qty.times(linkedCost));
            linkedReturnCount += 1;
            cancelledReturnCostById.set(move.id, linkedCost);
            linkedReturnCostById.set(move.id, linkedCost);
            continue;
          }
          linkedReturnQty = linkedReturnQty.plus(qty);
          linkedReturnCount += 1;
          const bucket = monthLinkedReturns.get(linkedId);
          if (bucket) {
            bucket.qty = bucket.qty.plus(qty);
            if (move.id) bucket.moves.push({ id: move.id, qty });
          } else {
            monthLinkedReturns.set(linkedId, {
              qty,
              unitCost: linkedCost,
              moves: move.id ? [{ id: move.id, qty }] : [],
            });
          }
          if (move.id) linkedReturnCostById.set(move.id, linkedCost);
        } else if (!linkedId || !sameMonthOutboundIds.has(linkedId)) {
          hasUnlinkedPositive = true;
        }
      }
    }

    // Reversals (qty < 0) targeting either a same-month linked return or a prior-period return in `moveUnitCosts`.
    let linkedVoidQty = money(0);
    let linkedVoidVal = money(0);
    let linkedVoidCount = 0;
    const linkedVoidCostById = new Map<string, Dec>();
    const priorVoidsToUndo: Array<{ reversedMoveId: string; qty: Dec; val: Dec }> = [];
    for (const move of moves) {
      if (move.value !== null) continue;
      const qty = money(move.quantity);
      if (qty.lessThan(0) && move.reversesMoveId) {
        const absQty = qty.negated();
        const cancelledCost = cancelledReturnCostById.get(move.reversesMoveId) ?? null;
        if (cancelledCost !== null) {
          linkedVoidQty = linkedVoidQty.plus(absQty);
          linkedVoidVal = linkedVoidVal.plus(absQty.times(cancelledCost));
          linkedVoidCount += 1;
          if (move.id) linkedVoidCostById.set(move.id, cancelledCost);
          continue;
        }
        const priorRec = !legacyPerReturnRounding ? (returnTracking.byReturnMove.get(move.reversesMoveId) ?? null) : null;
        if (priorRec !== null) {
          const voidVal = absQty.equals(priorRec.qty)
            ? priorRec.val
            : absQty.times(priorRec.val).dividedBy(priorRec.qty);
          const voidUnitCost = absQty.greaterThan(0) ? voidVal.dividedBy(absQty) : priorRec.val;
          linkedVoidQty = linkedVoidQty.plus(absQty);
          linkedVoidVal = linkedVoidVal.plus(voidVal);
          linkedVoidCount += 1;
          if (move.id) linkedVoidCostById.set(move.id, voidUnitCost);
          priorVoidsToUndo.push({ reversedMoveId: move.reversesMoveId, qty: absQty, val: voidVal });
          continue;
        }
        const voidedCost =
          linkedReturnCostById.get(move.reversesMoveId) ?? moveUnitCosts.get(move.reversesMoveId) ?? null;
        if (voidedCost !== null) {
          linkedVoidQty = linkedVoidQty.plus(absQty);
          linkedVoidVal = linkedVoidVal.plus(absQty.times(voidedCost));
          linkedVoidCount += 1;
          if (move.id) linkedVoidCostById.set(move.id, voidedCost);
        }
      }
    }

    // Apply cumulative prior-return adjustments after accounting for any prior returns voided in this month.
    const effectivePriorByTarget = new Map<string, LinkedReturnState>();
    for (const [id, st] of returnTracking.byTarget) {
      effectivePriorByTarget.set(id, { qty: st.qty, val: st.val });
    }
    for (const v of priorVoidsToUndo) {
      const rec = returnTracking.byReturnMove.get(v.reversedMoveId);
      if (!rec) continue;
      const st = effectivePriorByTarget.get(rec.linkedId);
      if (!st) continue;
      const nextQty = Decimal.max(money(0), st.qty.minus(v.qty));
      const nextVal = Decimal.max(money(0), st.val.minus(v.val));
      if (nextQty.isZero()) effectivePriorByTarget.delete(rec.linkedId);
      else effectivePriorByTarget.set(rec.linkedId, { qty: nextQty, val: nextVal });
    }
    for (const [linkedId, entry] of monthLinkedReturns) {
      const prior = !legacyPerReturnRounding ? effectivePriorByTarget.get(linkedId) : undefined;
      if (prior && prior.qty.greaterThan(0)) {
        const cumTarget = prior.qty.plus(entry.qty).times(entry.unitCost);
        const incrementalVal = Decimal.max(money(0), cumTarget.minus(prior.val));
        linkedReturnVal = linkedReturnVal.plus(incrementalVal);
      } else {
        linkedReturnVal = linkedReturnVal.plus(entry.qty.times(entry.unitCost));
      }
    }

    const allowUnlinkedPositive = nonCountPoolQty.greaterThan(0) && nonCountPoolVal.greaterThanOrEqualTo(0);
    if ((linkedReturnQty.greaterThan(0) || linkedVoidQty.greaterThan(0)) && (!hasUnlinkedPositive || allowUnlinkedPositive)) {
      const netLinkedQty = linkedReturnQty.minus(linkedVoidQty);
      const netLinkedVal = linkedReturnVal.minus(linkedVoidVal);
      const otherUnvaluedQty = unvaluedQuantity.minus(netLinkedQty);
      const otherOutQty = otherUnvaluedQty.negated();
      const effectivePoolQty = pool.plus(netLinkedQty);
      const effectivePoolVal = opening.value.plus(valuedValue).plus(netLinkedVal);
      const minorUnit = new Decimal(1).dividedBy(new Decimal(10).pow(scale));
      const writeOffTolerance = minorUnit.times(Math.max(1, linkedReturnCount + linkedVoidCount + countMoveCount));
      const hasPositiveEffectivePool =
        effectivePoolQty.greaterThan(0) && effectivePoolVal.greaterThanOrEqualTo(0);
      const isFullZeroWriteOff =
        effectivePoolQty.isZero() &&
        otherUnvaluedQty.isZero() &&
        effectivePoolVal.abs().lessThanOrEqualTo(writeOffTolerance);

      const commitLinkedReturnTracking = () => {
        if (legacyPerReturnRounding) return;
        for (const v of priorVoidsToUndo) {
          undoLinkedReturn(returnTracking, v.reversedMoveId, v.qty);
        }
        let runningUnrounded = money(0);
        let runningRounded = money(0);
        const sortedReturns = [...monthLinkedReturns.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        for (const [linkedId, entry] of sortedReturns) {
          const prev = returnTracking.byTarget.get(linkedId) ?? { qty: money(0), val: money(0) };
          const incUnrounded = prev.qty.greaterThan(0)
            ? Decimal.max(money(0), prev.qty.plus(entry.qty).times(entry.unitCost).minus(prev.val))
            : entry.qty.times(entry.unitCost);
          runningUnrounded = runningUnrounded.plus(incUnrounded);
          const nextRounded = runningUnrounded.toDecimalPlaces(scale);
          const alloc = Decimal.max(money(0), nextRounded.minus(runningRounded));
          runningRounded = nextRounded;
          returnTracking.byTarget.set(linkedId, { qty: prev.qty.plus(entry.qty), val: prev.val.plus(alloc) });
          const allocUnitCost = entry.qty.greaterThan(0) ? alloc.dividedBy(entry.qty) : entry.unitCost;
          let retRunningUnrounded = money(0);
          let retRunningRounded = money(0);
          for (const rm of entry.moves) {
            retRunningUnrounded = retRunningUnrounded.plus(rm.qty.times(allocUnitCost));
            const nextRetRounded = retRunningUnrounded.toDecimalPlaces(scale);
            const rmVal = Decimal.max(money(0), nextRetRounded.minus(retRunningRounded));
            retRunningRounded = nextRetRounded;
            const rmUnitCost = rm.qty.greaterThan(0) ? rmVal.dividedBy(rm.qty) : allocUnitCost;
            linkedReturnCostById.set(rm.id, rmUnitCost);
            returnTracking.byReturnMove.set(rm.id, { linkedId, qty: rm.qty, val: rmVal });
          }
        }
      };

      if (isFullZeroWriteOff || hasPositiveEffectivePool) {
        const writeOffBasisQty = nonCountPoolQty.plus(netLinkedQty);
        const writeOffBasisVal = nonCountPoolVal.plus(netLinkedVal);
        const effectiveAvg = isFullZeroWriteOff
          ? writeOffBasisQty.greaterThan(0) && writeOffBasisVal.greaterThanOrEqualTo(0)
            ? writeOffBasisVal.dividedBy(writeOffBasisQty)
            : linkedReturnQty.greaterThan(0)
              ? linkedReturnVal.dividedBy(linkedReturnQty)
              : linkedVoidVal.dividedBy(linkedVoidQty)
          : effectivePoolVal.dividedBy(effectivePoolQty);
        const outValue =
          isFullZeroWriteOff || otherOutQty.equals(effectivePoolQty)
            ? opening.value.plus(valuedValue).toDecimalPlaces(scale)
            : otherOutQty.times(effectiveAvg).minus(netLinkedVal).toDecimalPlaces(scale);
        const closing = {
          quantity: opening.quantity.plus(total),
          value: opening.value.plus(valuedValue).minus(outValue),
        };
        commitLinkedReturnTracking();
        for (const move of moves) {
          if (move.value !== null || !move.id) continue;
          const exactCost = linkedReturnCostById.get(move.id) ?? linkedVoidCostById.get(move.id) ?? null;
          moveUnitCosts.set(move.id, exactCost ?? effectiveAvg);
        }
        return {
          closing,
          layers: [],
          unpricedMove: false,
          figures: {
            month,
            openingQuantity: plain(opening.quantity),
            openingValue: plain(opening.value),
            inQuantity: plain(valuedQuantity),
            inValue: plain(valuedValue),
            outQuantity: plain(outQuantity),
            outValue: plain(outValue),
            closingQuantity: plain(closing.quantity),
            closingValue: plain(closing.value),
            unitCost: plain(effectiveAvg.toDecimalPlaces(6)),
          },
        };
      }

      // When a voided return was already blended into the pool (e.g. an earlier month bought at a
      // different price, issued part of the blended pool, and closed), subtracting the return's
      // original recorded cost can leave residual value on zero quantity or drive effectivePoolVal
      // negative. Fall back to the pre-void blended pool average (preserving strict refusal for
      // mismatched counts when no void is involved).
      if (linkedVoidQty.greaterThan(0)) {
        const preVoidPoolQty = pool.plus(linkedReturnQty);
        const preVoidPoolVal = opening.value.plus(valuedValue).plus(linkedReturnVal);
        if (preVoidPoolQty.greaterThan(0) && preVoidPoolVal.greaterThanOrEqualTo(0)) {
          const preVoidAvg = preVoidPoolVal.dividedBy(preVoidPoolQty);
          const nonReturnOutQty = unvaluedQuantity.minus(linkedReturnQty).negated();
          const outValue = nonReturnOutQty.equals(preVoidPoolQty)
            ? opening.value.plus(valuedValue).toDecimalPlaces(scale)
            : nonReturnOutQty.times(preVoidAvg).minus(linkedReturnVal).toDecimalPlaces(scale);
          const closing = {
            quantity: opening.quantity.plus(total),
            value: opening.value.plus(valuedValue).minus(outValue),
          };
          commitLinkedReturnTracking();
          for (const move of moves) {
            if (move.value !== null || !move.id) continue;
            const exactReturnCost = linkedReturnCostById.get(move.id) ?? null;
            moveUnitCosts.set(move.id, exactReturnCost ?? preVoidAvg);
          }
          return {
            closing,
            layers: [],
            unpricedMove: false,
            figures: {
              month,
              openingQuantity: plain(opening.quantity),
              openingValue: plain(opening.value),
              inQuantity: plain(valuedQuantity),
              inValue: plain(valuedValue),
              outQuantity: plain(outQuantity),
              outValue: plain(outValue),
              closingQuantity: plain(closing.quantity),
              closingValue: plain(closing.value),
              unitCost: plain(preVoidAvg.toDecimalPlaces(6)),
            },
          };
        }
      }

      // Cross-period linked return/void present, but the effective pool is negative or unreconciled:
      // refuse as unpriced rather than falling back to a mismatched basis that could strand value.
      const outValue = money(0);
      const closing = { quantity: opening.quantity.plus(total), value: opening.value.plus(valuedValue) };
      return {
        closing,
        layers: [],
        unpricedMove: true,
        figures: {
          month,
          openingQuantity: plain(opening.quantity),
          openingValue: plain(opening.value),
          inQuantity: plain(valuedQuantity),
          inValue: plain(valuedValue),
          outQuantity: plain(outQuantity),
          outValue: plain(outValue),
          closingQuantity: plain(closing.quantity),
          closingValue: plain(closing.value),
          unitCost: null,
        },
      };
    }
  }

  // Standard monthly weighted average (no cross-period linked return priced from prior periods).
  if (average !== null) {
    const outValue = outQuantity.times(average).toDecimalPlaces(scale);
    const closing = { quantity: opening.quantity.plus(total), value: opening.value.plus(valuedValue).minus(outValue) };
    if (!legacyPerReturnRounding) {
      const reversedInMonth = new Set<string>();
      for (const move of moves) {
        if (move.value === null && move.reversesMoveId) reversedInMonth.add(move.reversesMoveId);
      }
      const sameMonthOutQty = new Map<string, Dec>();
      const sameMonthRetQty = new Map<string, Dec>();
      for (const move of moves) {
        if (move.value !== null) continue;
        const qty = money(move.quantity);
        if (move.id && qty.lessThan(0)) {
          sameMonthOutQty.set(move.id, qty.negated());
        } else if (
          qty.greaterThan(0) &&
          move.returnOfMoveId &&
          sameMonthOutboundIds.has(move.returnOfMoveId) &&
          (!move.id || !reversedInMonth.has(move.id))
        ) {
          sameMonthRetQty.set(move.returnOfMoveId, (sameMonthRetQty.get(move.returnOfMoveId) ?? money(0)).plus(qty));
        }
      }
      for (const [linkedId, retQty] of sameMonthRetQty) {
        const origQty = sameMonthOutQty.get(linkedId);
        if (!origQty || !retQty.greaterThan(0)) continue;
        // Net month posting rounds `(origQty - retQty) * average`, so the implied value restored
        // by same-month returns is `round(origQty * avg) - round((origQty - retQty) * avg)`.
        const impliedRetVal = Decimal.max(
          money(0),
          origQty.times(average).toDecimalPlaces(scale).minus(origQty.minus(retQty).times(average).toDecimalPlaces(scale)),
        );
        returnTracking.byTarget.set(linkedId, { qty: retQty, val: impliedRetVal });
      }
    }
    for (const move of moves) {
      if (move.value === null && move.id) {
        moveUnitCosts.set(move.id, average);
      }
    }
    return {
      closing,
      layers: [],
      unpricedMove: false,
      figures: {
        month,
        openingQuantity: plain(opening.quantity),
        openingValue: plain(opening.value),
        inQuantity: plain(valuedQuantity),
        inValue: plain(valuedValue),
        outQuantity: plain(outQuantity),
        outValue: plain(outValue),
        closingQuantity: plain(closing.quantity),
        closingValue: plain(closing.value),
        unitCost: plain(average.toDecimalPlaces(6)),
      },
    };
  }

  const outValue = money(0);
  const closing = { quantity: opening.quantity.plus(total), value: opening.value.plus(valuedValue).minus(outValue) };
  return {
    closing,
    layers: [],
    unpricedMove: hasUnvalued,
    figures: {
      month,
      openingQuantity: plain(opening.quantity),
      openingValue: plain(opening.value),
      inQuantity: plain(valuedQuantity),
      inValue: plain(valuedValue),
      outQuantity: plain(outQuantity),
      outValue: plain(outValue),
      closingQuantity: plain(closing.quantity),
      closingValue: plain(closing.value),
      unitCost: null,
    },
  };
}

// Compute the month-level weighted-average pool fallback for temporary mid-month negative balances resolved by month-end.
function monthPoolFallback(opening: Balance, moves: readonly CostMove[]): Dec | null {
  let poolQty = opening.quantity;
  let poolVal = opening.value;
  for (const move of moves) {
    if (move.value !== null) {
      poolQty = poolQty.plus(money(move.quantity));
      poolVal = poolVal.plus(money(move.value));
    }
  }
  return poolQty.greaterThan(0) && poolVal.greaterThanOrEqualTo(0) ? poolVal.dividedBy(poolQty) : null;
}

// Moving weighted average: recalculates average unit cost after each valued receipt.
function foldMonthMovingAverage(
  opening: Balance,
  month: string,
  moves: readonly CostMove[],
  scale: number,
  moveUnitCosts: Map<string, Dec>,
  returnTracking: ReturnTracking,
  legacyPerReturnRounding = false,
): { figures: MonthFigures; closing: Balance; layers: InternalLayer[]; unpricedMove: boolean } {
  const ordered = sortMovesForMonth(moves, legacyPerReturnRounding);
  const sameMonthMoveIds = new Set<string>();
  for (const m of ordered) {
    if (m.id) sameMonthMoveIds.add(m.id);
  }
  const fallbackAvg = monthPoolFallback(opening, ordered);
  let runningQty = opening.quantity;
  let runningVal = opening.value;
  let lastKnownUnitCost: Dec | null = runningQty.greaterThan(0) ? runningVal.dividedBy(runningQty) : null;
  let inQty = money(0);
  let inVal = money(0);
  let outQty = money(0);
  let outVal = money(0);
  let priorReturnQty = money(0);
  let priorReturnVal = money(0);
  const sameMonthPriorReturnIds = new Set<string>();
  let hadVoidedReturn = false;
  let unpricedMove = false;

  for (const move of ordered) {
    const qty = money(move.quantity);
    if (move.value !== null) {
      const val = money(move.value);
      inQty = inQty.plus(qty);
      inVal = inVal.plus(val);
      runningQty = runningQty.plus(qty);
      runningVal = runningVal.plus(val);
      if (runningQty.greaterThan(0)) {
        lastKnownUnitCost = runningVal.dividedBy(runningQty);
      }
      continue;
    }

    // Unvalued move: issue / void of a return (qty < 0) or return/reversal of an outbound move (qty > 0).
    outQty = outQty.plus(qty.negated());
    if (qty.lessThan(0)) {
      const issueQty = qty.negated();
      const voidedReturnCost = move.reversesMoveId ? (moveUnitCosts.get(move.reversesMoveId) ?? null) : null;
      let unitCost: Dec | null = null;
      if (voidedReturnCost !== null) {
        hadVoidedReturn = true;
        if (runningQty.greaterThan(0) && runningVal.greaterThanOrEqualTo(0)) {
          const voidedVal = issueQty.times(voidedReturnCost).toDecimalPlaces(scale);
          if (issueQty.equals(runningQty)) {
            // Emptying stock: take all of runningVal so closing quantity 0 carries closing value 0.
            unitCost = runningVal.dividedBy(runningQty);
          } else if (runningQty.greaterThan(issueQty) && voidedVal.greaterThan(runningVal)) {
            // Recorded return cost exceeds remaining value while stock stays on hand: fall back to running average.
            unitCost = runningVal.dividedBy(runningQty);
          } else {
            unitCost = voidedReturnCost;
          }
        } else if (fallbackAvg !== null) {
          unitCost = fallbackAvg;
        } else {
          unitCost = voidedReturnCost;
        }
      } else if (runningQty.greaterThan(0) && runningVal.greaterThanOrEqualTo(0)) {
        unitCost = runningVal.dividedBy(runningQty);
      } else if (fallbackAvg !== null) {
        unitCost = fallbackAvg;
      } else {
        unpricedMove = true;
      }
      if (unitCost !== null) {
        const moveOutVal =
          runningQty.greaterThan(0) && runningVal.greaterThanOrEqualTo(0) && issueQty.equals(runningQty)
            ? runningVal.toDecimalPlaces(scale)
            : issueQty.times(unitCost).toDecimalPlaces(scale);
        if (move.id) moveUnitCosts.set(move.id, unitCost);
        if (move.reversesMoveId) {
          undoLinkedReturn(returnTracking, move.reversesMoveId, issueQty);
        }
        if (move.reversesMoveId && sameMonthPriorReturnIds.has(move.reversesMoveId)) {
          priorReturnQty = priorReturnQty.minus(issueQty);
          priorReturnVal = priorReturnVal.minus(moveOutVal);
        }
        runningQty = runningQty.minus(issueQty);
        runningVal = runningVal.minus(moveOutVal);
        outVal = outVal.plus(moveOutVal);
        if (runningQty.greaterThan(0)) {
          lastKnownUnitCost = runningVal.dividedBy(runningQty);
        } else {
          lastKnownUnitCost = unitCost;
        }
      } else {
        runningQty = runningQty.minus(issueQty);
      }
    } else {
      // Unvalued stock-in (sale_return or reversal of a sale).
      const linkedId = move.returnOfMoveId ?? move.reversesMoveId ?? null;
      const hasLinkedCost = linkedId !== null && moveUnitCosts.has(linkedId);
      const fromPriorPeriod = hasLinkedCost && !sameMonthMoveIds.has(linkedId);
      let unitCost: Dec | null = hasLinkedCost ? (moveUnitCosts.get(linkedId) ?? null) : null;
      if (unitCost === null) {
        if (runningQty.greaterThan(0) && runningVal.greaterThanOrEqualTo(0)) {
          unitCost = runningVal.dividedBy(runningQty);
        } else if (lastKnownUnitCost !== null) {
          unitCost = lastKnownUnitCost;
        } else if (fallbackAvg !== null) {
          unitCost = fallbackAvg;
        } else {
          unpricedMove = true;
        }
      }
      if (unitCost !== null) {
        const returnVal =
          hasLinkedCost && !legacyPerReturnRounding
            ? priceLinkedReturn(returnTracking, linkedId, move.id, qty, unitCost, scale)
            : qty.times(unitCost).toDecimalPlaces(scale);
        const effectiveUnitCost = !legacyPerReturnRounding && qty.greaterThan(0) ? returnVal.dividedBy(qty) : unitCost;
        if (move.id) moveUnitCosts.set(move.id, effectiveUnitCost);
        if (fromPriorPeriod) {
          priorReturnQty = priorReturnQty.plus(qty);
          priorReturnVal = priorReturnVal.plus(returnVal);
          if (move.id) sameMonthPriorReturnIds.add(move.id);
        }
        runningQty = runningQty.plus(qty);
        runningVal = runningVal.plus(returnVal);
        outVal = outVal.minus(returnVal);
        lastKnownUnitCost = runningQty.greaterThan(0) ? runningVal.dividedBy(runningQty) : unitCost;
      } else {
        runningQty = runningQty.plus(qty);
      }
    }
  }

  const closing = {
    quantity: opening.quantity.plus(inQty).minus(outQty),
    value: opening.value.plus(inVal).minus(outVal),
  };
  if (
    hadVoidedReturn &&
    ((closing.quantity.isZero() && !closing.value.isZero()) ||
      (closing.quantity.greaterThanOrEqualTo(0) && closing.value.lessThan(0)))
  ) {
    unpricedMove = true;
  }
  const displayOutQty = outQty.plus(priorReturnQty);
  const displayOutVal = outVal.plus(priorReturnVal);
  let displayUnitCost: Dec | null = null;
  if (!unpricedMove) {
    if (displayOutQty.greaterThan(0) && displayOutVal.greaterThanOrEqualTo(0)) {
      displayUnitCost = displayOutVal.dividedBy(displayOutQty);
    } else if (closing.quantity.greaterThan(0) && closing.value.greaterThanOrEqualTo(0)) {
      displayUnitCost = closing.value.dividedBy(closing.quantity);
    } else if (lastKnownUnitCost !== null) {
      displayUnitCost = lastKnownUnitCost;
    }
  }

  return {
    closing,
    layers: [],
    unpricedMove,
    figures: {
      month,
      openingQuantity: plain(opening.quantity),
      openingValue: plain(opening.value),
      inQuantity: plain(inQty),
      inValue: plain(inVal),
      outQuantity: plain(outQty),
      outValue: plain(outVal),
      closingQuantity: plain(closing.quantity),
      closingValue: plain(closing.value),
      unitCost: displayUnitCost === null ? null : plain(displayUnitCost.toDecimalPlaces(6)),
    },
  };
}

// FIFO: consumes oldest cost layers first and carries remaining layers into the next month.
function foldMonthFifo(
  opening: Balance,
  openingLayers: readonly InternalLayer[],
  month: string,
  moves: readonly CostMove[],
  scale: number,
  moveUnitCosts: Map<string, Dec>,
  returnTracking: ReturnTracking,
  legacyPerReturnRounding = false,
): { figures: MonthFigures; closing: Balance; layers: InternalLayer[]; unpricedMove: boolean } {
  const ordered = sortMovesForMonth(moves, legacyPerReturnRounding);
  const sameMonthMoveIds = new Set<string>();
  for (const m of ordered) {
    if (m.id) sameMonthMoveIds.add(m.id);
  }
  const fallbackAvg = monthPoolFallback(opening, ordered);
  const queue: InternalLayer[] = openingLayers.map((l) => ({ ...l }));
  let inQty = money(0);
  let inVal = money(0);
  let outQty = money(0);
  let outVal = money(0);
  let priorReturnQty = money(0);
  let priorReturnVal = money(0);
  const sameMonthPriorReturnIds = new Set<string>();
  let shortfallQty = money(0);
  let unpricedMove = false;
  const shortfallEntries: Array<{
    moveId: string | null;
    totalQty: Dec;
    remaining: Dec;
    costAcc: Dec;
    // Value already booked into `inVal` for valued negative adjustments/counts (0 for unvalued issues).
    alreadyBookedVal: Dec;
  }> = [];

  const queueAverage = (): Dec | null => {
    let q = money(0);
    let v = money(0);
    for (const l of queue) {
      q = q.plus(l.qty);
      v = v.plus(l.val);
    }
    return q.greaterThan(0) ? v.dividedBy(q) : null;
  };
  let lastKnownUnitCost: Dec | null = queueAverage();

  // Consume `requestedQty` from the front of `queue`, returning `{ consumedQty, cost }`.
  const consumeFromQueue = (requestedQty: Dec): { consumedQty: Dec; cost: Dec } => {
    let remaining = requestedQty;
    let rawCost = money(0);
    let consumed = money(0);
    while (remaining.greaterThan(0) && queue.length > 0) {
      const head = queue[0] as InternalLayer;
      if (remaining.greaterThanOrEqualTo(head.qty)) {
        rawCost = rawCost.plus(head.val);
        consumed = consumed.plus(head.qty);
        remaining = remaining.minus(head.qty);
        queue.shift();
      } else {
        const sliceRaw = remaining.times(head.val).dividedBy(head.qty);
        const sliceRounded = sliceRaw.toDecimalPlaces(scale);
        rawCost = rawCost.plus(sliceRounded);
        head.qty = head.qty.minus(remaining);
        head.val = head.val.minus(sliceRounded);
        if (head.val.lessThan(0)) head.val = money(0);
        head.unitCost = head.qty.greaterThan(0) ? head.val.dividedBy(head.qty) : head.unitCost;
        consumed = consumed.plus(remaining);
        remaining = money(0);
      }
    }
    const roundedCost = rawCost.toDecimalPlaces(scale);
    // Absorb any rounding residual on the next remaining layer so sum(layers.val) matches closingValue identically.
    const residual = rawCost.minus(roundedCost);
    if (!residual.isZero() && queue.length > 0) {
      const next = queue[0] as InternalLayer;
      const adjusted = next.val.plus(residual);
      if (adjusted.greaterThanOrEqualTo(0)) {
        next.val = adjusted;
        next.unitCost = next.qty.greaterThan(0) ? next.val.dividedBy(next.qty) : next.unitCost;
      }
    }
    return { consumedQty: consumed, cost: roundedCost };
  };

  // Cover any earlier intra-month shortfall once a new layer arrives.
  const coverShortfall = () => {
    if (!shortfallQty.greaterThan(0) || queue.length === 0) return;
    const { consumedQty, cost } = consumeFromQueue(shortfallQty);
    shortfallQty = shortfallQty.minus(consumedQty);
    outVal = outVal.plus(cost);
    if (consumedQty.greaterThan(0)) {
      const avgCoverCost = cost.dividedBy(consumedQty);
      lastKnownUnitCost = avgCoverCost;
      let toAllocate = consumedQty;
      let bookedOffset = money(0);
      while (toAllocate.greaterThan(0) && shortfallEntries.length > 0) {
        const entry = shortfallEntries[0]!;
        const take = Decimal.min(entry.remaining, toAllocate);
        entry.costAcc = entry.costAcc.plus(take.times(avgCoverCost));
        if (entry.alreadyBookedVal.greaterThan(0)) {
          const bookedSlice = take.equals(entry.remaining)
            ? entry.alreadyBookedVal
            : take.times(entry.alreadyBookedVal).dividedBy(entry.remaining).toDecimalPlaces(scale);
          entry.alreadyBookedVal = entry.alreadyBookedVal.minus(bookedSlice);
          bookedOffset = bookedOffset.plus(bookedSlice);
        }
        entry.remaining = entry.remaining.minus(take);
        toAllocate = toAllocate.minus(take);
        if (entry.remaining.isZero()) {
          if (entry.moveId) {
            moveUnitCosts.set(entry.moveId, entry.costAcc.dividedBy(entry.totalQty));
          }
          shortfallEntries.shift();
        }
      }
      if (!bookedOffset.isZero()) {
        outVal = outVal.minus(bookedOffset.toDecimalPlaces(scale));
      }
    }
  };

  for (const move of ordered) {
    const qty = money(move.quantity);
    if (move.value !== null) {
      const val = money(move.value);
      inQty = inQty.plus(qty);
      inVal = inVal.plus(val);
      if (qty.greaterThan(0)) {
        const unitCost = val.dividedBy(qty);
        queue.push({ sourceDate: move.date, sourceMoveId: move.id ?? null, qty, unitCost, val });
        coverShortfall();
      } else {
        // Purchase reversal or valued negative adjustment: remove from matching layer first, then oldest layers.
        let removeQty = qty.negated();
        let removeVal = val.negated();
        if (move.reversesMoveId) {
          const idx = queue.findIndex((l) => l.sourceMoveId === move.reversesMoveId);
          if (idx >= 0) {
            const target = queue[idx] as InternalLayer;
            if (removeQty.greaterThanOrEqualTo(target.qty)) {
              removeQty = removeQty.minus(target.qty);
              removeVal = removeVal.minus(target.val);
              queue.splice(idx, 1);
            } else {
              target.qty = target.qty.minus(removeQty);
              target.val = target.val.minus(removeVal);
              if (target.val.lessThan(0)) target.val = money(0);
              target.unitCost = target.qty.greaterThan(0) ? target.val.dividedBy(target.qty) : target.unitCost;
              removeQty = money(0);
              removeVal = money(0);
            }
          }
        }
        while (removeQty.greaterThan(0) && queue.length > 0) {
          const head = queue[0] as InternalLayer;
          if (removeQty.greaterThanOrEqualTo(head.qty)) {
            removeQty = removeQty.minus(head.qty);
            removeVal = removeVal.minus(head.val);
            queue.shift();
          } else {
            const targetDeduct = removeQty.times(head.unitCost).toDecimalPlaces(scale);
            const deductVal = removeVal.greaterThan(0)
              ? Decimal.min(head.val, removeVal, targetDeduct)
              : Decimal.min(head.val, targetDeduct);
            head.qty = head.qty.minus(removeQty);
            head.val = head.val.minus(deductVal);
            head.unitCost = head.qty.greaterThan(0) ? head.val.dividedBy(head.qty) : head.unitCost;
            removeVal = removeVal.minus(deductVal);
            removeQty = money(0);
          }
        }
        // Carry any remaining excess reversal value across subsequent remaining layers without going negative.
        for (let i = 0; i < queue.length && removeVal.greaterThan(0); i += 1) {
          const layer = queue[i] as InternalLayer;
          const deduct = Decimal.min(layer.val, removeVal);
          layer.val = layer.val.minus(deduct);
          layer.unitCost = layer.qty.greaterThan(0) ? layer.val.dividedBy(layer.qty) : layer.unitCost;
          removeVal = removeVal.minus(deduct);
        }
        if (removeQty.greaterThan(0)) {
          shortfallQty = shortfallQty.plus(removeQty);
          shortfallEntries.push({
            moveId: null,
            totalQty: removeQty,
            remaining: removeQty,
            costAcc: money(0),
            alreadyBookedVal: removeVal.greaterThan(0) ? removeVal : money(0),
          });
        }
      }
      continue;
    }

    // Unvalued move: issue / void of a return (qty < 0) or return/reversal of an outbound move (qty > 0).
    outQty = outQty.plus(qty.negated());
    if (qty.lessThan(0)) {
      const issueQty = qty.negated();
      let consumedQty = money(0);
      let cost = money(0);
      // If reversing a return move, consume from that return's own FIFO layer first so voiding
      // a return nets strictly to zero instead of pulling from an older different-cost layer.
      if (move.reversesMoveId) {
        const idx = queue.findIndex((l) => l.sourceMoveId === move.reversesMoveId);
        if (idx >= 0) {
          const target = queue[idx]!;
          if (issueQty.greaterThanOrEqualTo(target.qty)) {
            consumedQty = target.qty;
            cost = target.val.toDecimalPlaces(scale);
            queue.splice(idx, 1);
          } else {
            const sliceRaw = issueQty.times(target.val).dividedBy(target.qty);
            const sliceRounded = sliceRaw.toDecimalPlaces(scale);
            consumedQty = issueQty;
            cost = sliceRounded;
            target.qty = target.qty.minus(issueQty);
            target.val = target.val.minus(sliceRounded);
            if (target.val.lessThan(0)) target.val = money(0);
            target.unitCost = target.qty.greaterThan(0) ? target.val.dividedBy(target.qty) : target.unitCost;
          }
        }
      }
      const remainingAfterTarget = issueQty.minus(consumedQty);
      if (remainingAfterTarget.greaterThan(0)) {
        const extra = consumeFromQueue(remainingAfterTarget);
        consumedQty = consumedQty.plus(extra.consumedQty);
        cost = cost.plus(extra.cost);
      }
      if (move.reversesMoveId) {
        undoLinkedReturn(returnTracking, move.reversesMoveId, issueQty);
      }
      if (move.reversesMoveId && sameMonthPriorReturnIds.has(move.reversesMoveId)) {
        priorReturnQty = priorReturnQty.minus(consumedQty);
        priorReturnVal = priorReturnVal.minus(cost);
      }
      outVal = outVal.plus(cost);
      const leftover = issueQty.minus(consumedQty);
      if (consumedQty.greaterThan(0)) {
        lastKnownUnitCost = cost.dividedBy(consumedQty);
      }
      if (leftover.greaterThan(0)) {
        shortfallQty = shortfallQty.plus(leftover);
        shortfallEntries.push({
          moveId: move.id ?? null,
          totalQty: issueQty,
          remaining: leftover,
          costAcc: cost,
          alreadyBookedVal: money(0),
        });
      } else if (consumedQty.greaterThan(0) && move.id) {
        moveUnitCosts.set(move.id, cost.dividedBy(consumedQty));
      }
    } else {
      // Unvalued stock-in (sale_return, manual_return, or reversal of an outbound move).
      const linkedId = move.returnOfMoveId ?? move.reversesMoveId ?? null;
      // If the linked outbound move still has uncovered intra-month shortfall, cancel that uncovered
      // portion directly first (zero cost was consumed for it) and price only the already-consumed
      // portion at its actual consumed unit cost so reversing a shortfall issue nets strictly to zero.
      const sfIdx = linkedId ? shortfallEntries.findIndex((e) => e.moveId === linkedId) : -1;
      if (sfIdx >= 0) {
        const entry = shortfallEntries[sfIdx]!;
        const consumedSoFar = entry.totalQty.minus(entry.remaining);
        const cancelShortfall = Decimal.min(qty, entry.remaining);
        shortfallQty = shortfallQty.minus(cancelShortfall);
        entry.remaining = entry.remaining.minus(cancelShortfall);
        entry.totalQty = entry.totalQty.minus(cancelShortfall);
        if (entry.remaining.isZero()) {
          shortfallEntries.splice(sfIdx, 1);
          if (entry.totalQty.greaterThan(0) && entry.moveId) {
            moveUnitCosts.set(entry.moveId, entry.costAcc.dividedBy(entry.totalQty));
          }
        }
        const returnConsumedQty = qty.minus(cancelShortfall);
        if (returnConsumedQty.greaterThan(0)) {
          let unitCost: Dec | null = consumedSoFar.greaterThan(0) ? entry.costAcc.dividedBy(consumedSoFar) : null;
          if (unitCost === null) {
            unitCost = queueAverage() ?? fallbackAvg;
          }
          if (unitCost === null) {
            unpricedMove = true;
          } else {
            let returnVal: Dec;
            if (!legacyPerReturnRounding && linkedId) {
              if (returnConsumedQty.equals(consumedSoFar) && !returnTracking.byTarget.has(linkedId)) {
                returnVal = entry.costAcc.toDecimalPlaces(scale);
                returnTracking.byTarget.set(linkedId, { qty: returnConsumedQty, val: returnVal });
                if (move.id) {
                  returnTracking.byReturnMove.set(move.id, { linkedId, qty: returnConsumedQty, val: returnVal });
                }
              } else {
                returnVal = priceLinkedReturn(returnTracking, linkedId, move.id, returnConsumedQty, unitCost, scale);
              }
            } else {
              returnVal = returnConsumedQty.equals(consumedSoFar)
                ? entry.costAcc.toDecimalPlaces(scale)
                : returnConsumedQty.times(unitCost).toDecimalPlaces(scale);
            }
            const effectiveUnitCost =
              !legacyPerReturnRounding && returnConsumedQty.greaterThan(0) ? returnVal.dividedBy(returnConsumedQty) : unitCost;
            if (move.id) moveUnitCosts.set(move.id, effectiveUnitCost);
            lastKnownUnitCost = unitCost;
            outVal = outVal.minus(returnVal);
            queue.push({
              sourceDate: move.date,
              sourceMoveId: move.id ?? null,
              qty: returnConsumedQty,
              unitCost: effectiveUnitCost,
              val: returnVal,
            });
            coverShortfall();
          }
        }
        continue;
      }

      const hasLinkedCost = linkedId !== null && moveUnitCosts.has(linkedId);
      const fromPriorPeriod = hasLinkedCost && !sameMonthMoveIds.has(linkedId);
      let unitCost: Dec | null = hasLinkedCost ? (moveUnitCosts.get(linkedId) ?? null) : null;
      if (unitCost === null) {
        unitCost = queueAverage() ?? fallbackAvg;
      }
      if (unitCost === null) {
        unpricedMove = true;
      } else {
        const returnVal =
          hasLinkedCost && !legacyPerReturnRounding
            ? priceLinkedReturn(returnTracking, linkedId, move.id, qty, unitCost, scale)
            : qty.times(unitCost).toDecimalPlaces(scale);
        const effectiveUnitCost = !legacyPerReturnRounding && qty.greaterThan(0) ? returnVal.dividedBy(qty) : unitCost;
        if (move.id) moveUnitCosts.set(move.id, effectiveUnitCost);
        if (fromPriorPeriod) {
          priorReturnQty = priorReturnQty.plus(qty);
          priorReturnVal = priorReturnVal.plus(returnVal);
          if (move.id) sameMonthPriorReturnIds.add(move.id);
        }
        lastKnownUnitCost = unitCost;
        outVal = outVal.minus(returnVal);
        queue.push({ sourceDate: move.date, sourceMoveId: move.id ?? null, qty, unitCost: effectiveUnitCost, val: returnVal });
        coverShortfall();
      }
    }
  }

  // If any intra-month shortfall remained uncovered at month-end, price it with month fallback if available, else mark unpriced.
  if (shortfallQty.greaterThan(0)) {
    if (fallbackAvg !== null) {
      let bookedOffset = money(0);
      for (const entry of shortfallEntries) {
        if (entry.alreadyBookedVal.greaterThan(0)) {
          bookedOffset = bookedOffset.plus(entry.alreadyBookedVal);
        }
        if (entry.moveId) {
          const totalCost = entry.costAcc.plus(entry.remaining.times(fallbackAvg));
          moveUnitCosts.set(entry.moveId, totalCost.dividedBy(entry.totalQty));
        }
      }
      outVal = outVal.plus(shortfallQty.times(fallbackAvg).minus(bookedOffset).toDecimalPlaces(scale));
      lastKnownUnitCost = fallbackAvg;
      shortfallEntries.length = 0;
    } else {
      unpricedMove = true;
    }
  }

  const closing = {
    quantity: opening.quantity.plus(inQty).minus(outQty),
    value: opening.value.plus(inVal).minus(outVal),
  };

  // Reconcile final queue layer value with closing.value if exact rounding left a small delta while queue is non-empty.
  if (queue.length > 0 && closing.value.greaterThanOrEqualTo(0)) {
    const layerSum = queue.reduce((acc, l) => acc.plus(l.val), money(0));
    const delta = closing.value.minus(layerSum);
    if (delta.greaterThan(0)) {
      const last = queue[queue.length - 1] as InternalLayer;
      last.val = last.val.plus(delta);
      last.unitCost = last.qty.greaterThan(0) ? last.val.dividedBy(last.qty) : last.unitCost;
    } else if (delta.lessThan(0)) {
      let remaining = delta.negated();
      for (let i = queue.length - 1; i >= 0 && remaining.greaterThan(0); i -= 1) {
        const layer = queue[i] as InternalLayer;
        const deduct = Decimal.min(layer.val, remaining);
        layer.val = layer.val.minus(deduct);
        layer.unitCost = layer.qty.greaterThan(0) ? layer.val.dividedBy(layer.qty) : layer.unitCost;
        remaining = remaining.minus(deduct);
      }
    }
  }

  const displayOutQty = outQty.plus(priorReturnQty);
  const displayOutVal = outVal.plus(priorReturnVal);
  let displayUnitCost: Dec | null = null;
  if (!unpricedMove) {
    if (displayOutQty.greaterThan(0) && displayOutVal.greaterThanOrEqualTo(0)) {
      displayUnitCost = displayOutVal.dividedBy(displayOutQty);
    } else if (closing.quantity.greaterThan(0) && closing.value.greaterThanOrEqualTo(0)) {
      displayUnitCost = closing.value.dividedBy(closing.quantity);
    } else if (lastKnownUnitCost !== null) {
      displayUnitCost = lastKnownUnitCost;
    }
  }

  return {
    closing,
    layers: queue,
    unpricedMove,
    figures: {
      month,
      openingQuantity: plain(opening.quantity),
      openingValue: plain(opening.value),
      inQuantity: plain(inQty),
      inValue: plain(inVal),
      outQuantity: plain(outQty),
      outValue: plain(outVal),
      closingQuantity: plain(closing.quantity),
      closingValue: plain(closing.value),
      unitCost: displayUnitCost === null ? null : plain(displayUnitCost.toDecimalPlaces(6)),
    },
  };
}

export interface FoldOpenMonthsOptions extends FoldOptions {
  /**
   * When false, skips serializing intermediate FIFO layer arrays in the returned Map
   * (useful when callers only read `figures` and `unpricedMove` across unclosed months).
   * Defaults to true.
   */
  includeLayers?: boolean | undefined;
}

function prepareMonthlyBuckets(
  moves: readonly CostMove[],
  upToMonth: string,
): Map<string, CostMove[]> {
  const byMonth = new Map<string, CostMove[]>();
  const transfersByMonth = new Map<string, CostMove[]>();
  for (const move of moves) {
    const key = monthOf(move.date);
    if (key > upToMonth) continue;
    if (move.sourceType === 'transfer') {
      const tb = transfersByMonth.get(key);
      if (tb) tb.push(move);
      else transfersByMonth.set(key, [move]);
      continue;
    }
    const bucket = byMonth.get(key);
    if (bucket) bucket.push(move);
    else byMonth.set(key, [move]);
  }
  // Balanced same-entity transfer pairs net to zero and are excluded from costing/FIFO; unbalanced transfer moves are kept.
  for (const [key, transfers] of transfersByMonth) {
    const netQty = transfers.reduce((sum, m) => sum.plus(money(m.quantity)), money(0));
    if (!netQty.isZero()) {
      const bucket = byMonth.get(key);
      if (bucket) bucket.push(...transfers);
      else byMonth.set(key, [...transfers]);
    }
  }
  return byMonth;
}

function initOpeningLayers(
  method: StockCostingMethod,
  balance: Balance,
  openingLayers: readonly FifoLayer[] | undefined,
  syntheticMonth: string,
): InternalLayer[] {
  if (method !== 'fifo') return [];
  if (openingLayers && openingLayers.length > 0) {
    return openingLayers
      .filter((l) => money(l.remainingQuantity).greaterThan(0))
      .map((l) => ({
        sourceDate: l.sourceDate,
        sourceMoveId: l.sourceMoveId,
        qty: money(l.remainingQuantity),
        unitCost: money(l.unitCost),
        val: money(l.remainingValue),
      }));
  }
  if (balance.quantity.greaterThan(0)) {
    return [
      {
        sourceDate: `${syntheticMonth}-01`,
        sourceMoveId: null,
        qty: balance.quantity,
        unitCost: balance.value.dividedBy(balance.quantity),
        val: balance.value,
      },
    ];
  }
  return [];
}

// Folds all open move months up to `upToMonth` (inclusive) in a single ascending pass,
// returning a Map keyed by YYYY-MM with bit-for-bit identical MonthFiguresResult values to
// invoking monthFiguresWithLayers(moves, m, options) per month (plus `upToMonth`).
// Empty Map when there is no move on or before `upToMonth` and no balance carried in.
export function foldOpenMonthsWithLayers(
  moves: readonly CostMove[],
  upToMonth: string,
  options: FoldOpenMonthsOptions = {},
): Map<string, MonthFiguresResult> {
  const scale = options.scale ?? 4;
  const method: StockCostingMethod = options.method ?? 'monthly_weighted_average';
  const includeLayers = options.includeLayers !== false;
  const carried = options.opening ?? null;
  const byMonth = prepareMonthlyBuckets(moves, upToMonth);
  const results = new Map<string, MonthFiguresResult>();
  if (byMonth.size === 0 && carried === null) return results;

  const sortedMonths = [...byMonth.keys()].sort();
  let balance: Balance = carried
    ? { quantity: money(carried.quantity), value: money(carried.value) }
    : { quantity: money(0), value: money(0) };
  let layers = initOpeningLayers(method, balance, options.openingLayers, sortedMonths[0] ?? upToMonth);
  const moveUnitCosts = seedMoveUnitCosts(options.priorMoveUnitCosts);
  const returnTracking = seedReturnTracking(options.priorMoveReturns);
  const legacyPerReturnRounding = options.legacyPerReturnRounding === true;
  const foldOne = (m: string, list: readonly CostMove[]) => {
    if (method === 'moving_average') return foldMonthMovingAverage(balance, m, list, scale, moveUnitCosts, returnTracking, legacyPerReturnRounding);
    if (method === 'fifo') return foldMonthFifo(balance, layers, m, list, scale, moveUnitCosts, returnTracking, legacyPerReturnRounding);
    return foldMonthWeightedAverage(balance, m, list, scale, moveUnitCosts, returnTracking, legacyPerReturnRounding);
  };

  for (const key of sortedMonths) {
    const step = foldOne(key, byMonth.get(key) as CostMove[]);
    balance = step.closing;
    layers = step.layers;
    results.set(key, {
      figures: step.figures,
      layers: method === 'fifo' && includeLayers ? serializeLayers(step.layers) : [],
      unpricedMove: step.unpricedMove,
    });
  }
  if (!results.has(upToMonth)) {
    const finalStep = foldOne(upToMonth, []);
    results.set(upToMonth, {
      figures: finalStep.figures,
      layers: method === 'fifo' && includeLayers ? serializeLayers(finalStep.layers) : [],
      unpricedMove: finalStep.unpricedMove,
    });
  }
  return results;
}

// The figures, remaining FIFO layers, and per-move unit costs of `month` (YYYY-MM),
// carried from the first move's month (or from `options.opening` / `options.openingLayers`).
// Null when there is no move on or before `month` and no balance carried in.
export function monthFiguresWithMoveCosts(
  moves: readonly CostMove[],
  month: string,
  options: FoldOptions = {},
): MonthFiguresWithMoveCostsResult | null {
  const scale = options.scale ?? 4;
  const method: StockCostingMethod = options.method ?? 'monthly_weighted_average';
  const carried = options.opening ?? null;
  const byMonth = prepareMonthlyBuckets(moves, month);
  if (byMonth.size === 0 && carried === null) return null;

  let balance: Balance = carried
    ? { quantity: money(carried.quantity), value: money(carried.value) }
    : { quantity: money(0), value: money(0) };
  let layers = initOpeningLayers(method, balance, options.openingLayers, month);
  const moveUnitCosts = seedMoveUnitCosts(options.priorMoveUnitCosts);
  const returnTracking = seedReturnTracking(options.priorMoveReturns);
  const legacyPerReturnRounding = options.legacyPerReturnRounding === true;
  let last: { figures: MonthFigures; layers: InternalLayer[]; unpricedMove: boolean } | null = null;
  const foldOne = (m: string, list: readonly CostMove[]) => {
    if (method === 'moving_average') return foldMonthMovingAverage(balance, m, list, scale, moveUnitCosts, returnTracking, legacyPerReturnRounding);
    if (method === 'fifo') return foldMonthFifo(balance, layers, m, list, scale, moveUnitCosts, returnTracking, legacyPerReturnRounding);
    return foldMonthWeightedAverage(balance, m, list, scale, moveUnitCosts, returnTracking, legacyPerReturnRounding);
  };

  for (const key of [...byMonth.keys()].sort()) {
    const step = foldOne(key, byMonth.get(key) as CostMove[]);
    balance = step.closing;
    layers = step.layers;
    last = step;
  }
  if (last !== null && last.figures.month === month) {
    return {
      figures: last.figures,
      layers: method === 'fifo' ? serializeLayers(last.layers) : [],
      unpricedMove: last.unpricedMove,
      moveUnitCosts: serializeMoveUnitCosts(moveUnitCosts),
      returnMoveRecords: serializeReturnMoveRecords(returnTracking.byReturnMove),
    };
  }
  const finalStep = foldOne(month, []);
  return {
    figures: finalStep.figures,
    layers: method === 'fifo' ? serializeLayers(finalStep.layers) : [],
    unpricedMove: finalStep.unpricedMove,
    moveUnitCosts: serializeMoveUnitCosts(moveUnitCosts),
    returnMoveRecords: serializeReturnMoveRecords(returnTracking.byReturnMove),
  };
}

// The figures and remaining FIFO layers of `month` (YYYY-MM), carried from the first move's month (or from `options.opening` / `options.openingLayers`).
// Null when there is no move on or before `month` and no balance carried in.
// Keeps O(remaining layers) peak memory by serializing FIFO layers only for the final requested `month`.
export function monthFiguresWithLayers(
  moves: readonly CostMove[],
  month: string,
  options: FoldOptions = {},
): MonthFiguresResult | null {
  const res = monthFiguresWithMoveCosts(moves, month, options);
  if (res === null) return null;
  return {
    figures: res.figures,
    layers: res.layers,
    unpricedMove: res.unpricedMove,
  };
}

// Backwards-compatible wrapper returning MonthFigures | null.
export function monthFigures(moves: readonly CostMove[], month: string, options: FoldOptions = {}): MonthFigures | null {
  return monthFiguresWithLayers(moves, month, options)?.figures ?? null;
}
