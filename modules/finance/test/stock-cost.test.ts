// SPDX-License-Identifier: AGPL-3.0-only
// The provisional cost of stock by month (#2513): the weighted average per item for the month, carried from month to month, in exact decimals.
import { describe, expect, it } from 'vitest';
import { money } from '@ludy/l10n-vn';
import {
  foldOpenMonthsWithLayers,
  monthFigures,
  monthFiguresWithLayers,
  monthFiguresWithMoveCosts,
  nextMonth,
  type CostMove,
} from '../src/domain/stock-cost.ts';

const buy = (date: string, quantity: string, value: string): CostMove => ({ date, quantity, value });
const sell = (date: string, quantity: string): CostMove => ({ date, quantity: `-${quantity}`, value: null });

describe('the weighted average of a month', () => {
  it('prices what leaves at (opening value + value in) / (opening quantity + quantity in), and the three always add up', () => {
    const m = monthFigures([buy('2026-10-03', '10', '1000000'), buy('2026-10-12', '10', '1200000'), sell('2026-10-20', '5')], '2026-10');
    expect(m).toEqual({
      month: '2026-10',
      openingQuantity: '0',
      openingValue: '0',
      inQuantity: '20',
      inValue: '2200000',
      outQuantity: '5',
      outValue: '550000',
      closingQuantity: '15',
      closingValue: '1650000',
      unitCost: '110000',
    });
  });

  it('carries the closing of a month into the next: the opening is what was left, at what it was worth', () => {
    const moves = [buy('2026-10-03', '10', '1000000'), sell('2026-10-20', '4'), buy('2026-11-05', '4', '600000'), sell('2026-11-09', '10')];
    const months = ['2026-10', '2026-11'].map((month) => monthFigures(moves, month) as NonNullable<ReturnType<typeof monthFigures>>);
    expect(months.map((m) => [m.month, m.openingQuantity, m.openingValue, m.closingQuantity, m.closingValue])).toEqual([
      ['2026-10', '0', '0', '6', '600000'],
      // 600,000 + 600,000 over 6 + 4 units: 120,000 each; ten leave at that.
      ['2026-11', '6', '600000', '0', '0'],
    ]);
    expect(months[1]).toMatchObject({ unitCost: '120000', outQuantity: '10', outValue: '1200000' });
  });

  it('has a month with no move carry the closing of the one before, and nothing before the first move', () => {
    const moves = [buy('2026-08-31', '2', '200')];
    const months = ['2026-08', '2026-09', '2026-10'].map((month) => monthFigures(moves, month) as NonNullable<ReturnType<typeof monthFigures>>);
    expect(months.map((m) => [m.month, m.openingQuantity, m.closingQuantity, m.closingValue])).toEqual([
      ['2026-08', '0', '2', '200'],
      ['2026-09', '2', '2', '200'],
      ['2026-10', '2', '2', '200'],
    ]);
    // A month with no move has the average of what it carries, and nothing leaves in it.
    expect(months[2]).toMatchObject({ inQuantity: '0', outQuantity: '0', outValue: '0', unitCost: '100' });
    expect(monthFigures([buy('2026-11-01', '2', '200')], '2026-10')).toBeNull();
    expect(monthFigures([], '2026-10')).toBeNull();
  });

  it('takes back a purchase that was reversed: its value goes with it', () => {
    const m = monthFigures([buy('2026-10-03', '10', '1000000'), buy('2026-10-04', '-10', '-1000000')], '2026-10');
    expect(m).toMatchObject({ inQuantity: '0', inValue: '0', closingQuantity: '0', closingValue: '0', unitCost: null });
  });

  it('counts a sale taken back (a reversing move with no value of its own) as less going out', () => {
    const m = monthFigures([buy('2026-10-03', '10', '1000000'), sell('2026-10-10', '4'), { date: '2026-10-11', quantity: '1', value: null }], '2026-10');
    expect(m).toMatchObject({ outQuantity: '3', outValue: '300000', closingQuantity: '7', closingValue: '700000' });
  });

  it('rounds what leaves to four decimals from the exact average, so the closing value is the opening plus in less out', () => {
    const m = monthFigures([buy('2026-10-03', '3', '100'), sell('2026-10-04', '1')], '2026-10');
    // 100 / 3 = 33.333333...: one unit leaves at 33.3333, and the two left are worth what remains.
    expect(m).toMatchObject({ unitCost: '33.333333', outValue: '33.3333', closingQuantity: '2', closingValue: '66.6667' });
  });

  it('has no unit cost and values nothing at zero when nothing is there to spread the value over, and shows the stock negative', () => {
    const m = monthFigures([sell('2026-10-04', '5')], '2026-10');
    expect(m).toMatchObject({ unitCost: null, outQuantity: '5', outValue: '0', closingQuantity: '-5', closingValue: '0' });
  });

  it('ignores a move after the month asked for, and sums quantities with decimals exactly', () => {
    expect(monthFigures([buy('2026-10-03', '0.1', '10'), buy('2026-10-04', '0.2', '20'), buy('2026-11-01', '5', '500')], '2026-10')).toMatchObject({ inQuantity: '0.3', inValue: '30', unitCost: '100' });
  });

  it('answers a far month at once: the months between are carried, not walked', () => {
    const started = Date.now();
    expect(monthFigures([buy('2026-10-03', '2', '200')], '2099-12')).toMatchObject({ month: '2099-12', openingQuantity: '2', closingQuantity: '2', closingValue: '200', unitCost: '100' });
    expect(Date.now() - started).toBeLessThan(200);
  });
});

describe('the month after', () => {
  it('turns the year', () => {
    expect(nextMonth('2026-11')).toBe('2026-12');
    expect(nextMonth('2026-12')).toBe('2027-01');
    expect(nextMonth('2026-09')).toBe('2026-10');
  });
});

describe('moving average costing (#7039)', () => {
  it('recalculates running average after each valued receipt and preserves accounting identity', () => {
    const moves: CostMove[] = [
      { id: 'm1', date: '2026-10-02', quantity: '10', value: '1000000' },
      { id: 'm2', date: '2026-10-05', quantity: '-4', value: null },
      { id: 'm3', date: '2026-10-12', quantity: '10', value: '2000000' },
      { id: 'm4', date: '2026-10-20', quantity: '-6', value: null },
    ];
    // After m1: 10 @ 100,000. m2 sells 4 @ 100,000 = 400,000 -> 6 @ 600,000.
    // After m3: 16 @ 2,600,000 (162,500 each). m4 sells 6 @ 162,500 = 975,000 -> 10 @ 1,625,000.
    const m = monthFigures(moves, '2026-10', { method: 'moving_average', scale: 0 });
    expect(m).toMatchObject({
      inQuantity: '20',
      inValue: '3000000',
      outQuantity: '10',
      outValue: '1375000',
      closingQuantity: '10',
      closingValue: '1625000',
    });
    expect(money(m!.openingValue).plus(m!.inValue).minus(m!.outValue).toFixed()).toBe(m!.closingValue);
  });

  it('orders same-day valued receipts before unvalued issues deterministically', () => {
    const moves: CostMove[] = [
      { id: 'a-sell', date: '2026-10-05', quantity: '-3', value: null },
      { id: 'z-buy', date: '2026-10-05', quantity: '10', value: '1000000' },
    ];
    const m = monthFigures(moves, '2026-10', { method: 'moving_average', scale: 0 });
    expect(m).toMatchObject({ outQuantity: '3', outValue: '300000', closingQuantity: '7', closingValue: '700000' });
  });

  it('prices sale_return at the original sale unit cost and ignores transfer moves', () => {
    const moves: CostMove[] = [
      { id: 'p1', date: '2026-10-01', quantity: '10', value: '1000000' },
      { id: 's1', date: '2026-10-02', quantity: '-4', value: null },
      { id: 'p2', date: '2026-10-05', quantity: '10', value: '2000000' },
      { id: 't-out', date: '2026-10-06', quantity: '-5', value: null, sourceType: 'transfer' },
      { id: 't-in', date: '2026-10-06', quantity: '5', value: null, sourceType: 'transfer' },
      { id: 'r1', date: '2026-10-10', quantity: '1', value: null, sourceType: 'sale_return', returnOfMoveId: 's1' },
    ];
    // s1 sold 4 @ 100,000 = 400,000; r1 returns 1 @ 100,000 -> net outQuantity = 3, outValue = 300,000.
    const m = monthFigures(moves, '2026-10', { method: 'moving_average', scale: 0 });
    expect(m).toMatchObject({ outQuantity: '3', outValue: '300000', closingQuantity: '17', closingValue: '2700000' });
  });

  it('handles temporary mid-month negative balance resolved by month-end deterministically', () => {
    const moves: CostMove[] = [
      { id: 's1', date: '2026-10-02', quantity: '-4', value: null },
      { id: 'p1', date: '2026-10-10', quantity: '10', value: '1000000' },
    ];
    const m = monthFigures(moves, '2026-10', { method: 'moving_average', scale: 0 });
    expect(m).toMatchObject({ outQuantity: '4', outValue: '400000', closingQuantity: '6', closingValue: '600000' });
  });
});

describe('FIFO costing and layer carry-over (#7039)', () => {
  it('consumes oldest layers first across partial and multi-layer issues and carries remaining layers into month 2', () => {
    const m1Moves: CostMove[] = [
      { id: 'p1', date: '2026-10-01', quantity: '5', value: '500000' },
      { id: 'p2', date: '2026-10-05', quantity: '5', value: '700000' },
      { id: 's1', date: '2026-10-10', quantity: '-7', value: null },
    ];
    // 5 @ 100,000 (500,000) + 2 @ 140,000 (280,000) = 780,000 out; remaining 3 @ 140,000 (420,000).
    const m1 = monthFiguresWithLayers(m1Moves, '2026-10', { method: 'fifo', scale: 0 });
    expect(m1?.figures).toMatchObject({
      outQuantity: '7',
      outValue: '780000',
      closingQuantity: '3',
      closingValue: '420000',
    });
    expect(m1?.layers).toEqual([
      { sourceDate: '2026-10-05', sourceMoveId: 'p2', remainingQuantity: '3', unitCost: '140000', remainingValue: '420000' },
    ]);

    // Month 2 opens directly from month 1 closing balance + persisted FIFO layers without replaying month 1.
    const m2Moves: CostMove[] = [
      { id: 'p3', date: '2026-11-03', quantity: '4', value: '800000' },
      { id: 's2', date: '2026-11-12', quantity: '-5', value: null },
    ];
    // 3 @ 140,000 (420,000) + 2 @ 200,000 (400,000) = 820,000 out; remaining 2 @ 200,000 (400,000).
    const m2 = monthFiguresWithLayers(m2Moves, '2026-11', {
      method: 'fifo',
      scale: 0,
      opening: { quantity: m1!.figures.closingQuantity, value: m1!.figures.closingValue },
      openingLayers: m1!.layers,
    });
    expect(m2?.figures).toMatchObject({
      openingQuantity: '3',
      openingValue: '420000',
      inQuantity: '4',
      inValue: '800000',
      outQuantity: '5',
      outValue: '820000',
      closingQuantity: '2',
      closingValue: '400000',
    });
    expect(m2?.layers).toEqual([
      { sourceDate: '2026-11-03', sourceMoveId: 'p3', remainingQuantity: '2', unitCost: '200000', remainingValue: '400000' },
    ]);
  });

  it('preserves whole-dong accounting identity on repeating decimals and handles purchase reversals', () => {
    const moves: CostMove[] = [
      { id: 'p1', date: '2026-10-01', quantity: '3', value: '100' },
      { id: 'p2', date: '2026-10-02', quantity: '2', value: '400' },
      { id: 'rev-p2', date: '2026-10-03', quantity: '-2', value: '-400', sourceType: 'reversal', reversesMoveId: 'p2' },
      { id: 's1', date: '2026-10-04', quantity: '-1', value: null },
      { id: 's2', date: '2026-10-05', quantity: '-1', value: null },
    ];
    const res = monthFiguresWithLayers(moves, '2026-10', { method: 'fifo', scale: 0 });
    expect(res).not.toBeNull();
    const f = res!.figures;
    expect(money(f.openingValue).plus(f.inValue).minus(f.outValue).toFixed()).toBe(f.closingValue);
    expect(f.closingQuantity).toBe('1');
    const layerTotal = res!.layers.reduce((sum, l) => sum.plus(l.remainingValue), money(0)).toFixed();
    expect(layerTotal).toBe(f.closingValue);
  });

  it('covers mid-month negative FIFO issue from later same-month receipt and excludes transfer moves', () => {
    const moves: CostMove[] = [
      { id: 's1', date: '2026-10-02', quantity: '-4', value: null },
      { id: 't1', date: '2026-10-03', quantity: '-2', value: null, sourceType: 'transfer' },
      { id: 't2', date: '2026-10-03', quantity: '2', value: null, sourceType: 'transfer' },
      { id: 'p1', date: '2026-10-08', quantity: '10', value: '1000000' },
    ];
    const res = monthFiguresWithLayers(moves, '2026-10', { method: 'fifo', scale: 0 });
    expect(res?.figures).toMatchObject({ outQuantity: '4', outValue: '400000', closingQuantity: '6', closingValue: '600000' });
    expect(res?.layers).toEqual([
      { sourceDate: '2026-10-08', sourceMoveId: 'p1', remainingQuantity: '6', unitCost: '100000', remainingValue: '600000' },
    ]);
  });

  it('foldOpenMonthsWithLayers produces bit-for-bit identical figures and layers to per-month monthFiguresWithLayers across all 3 costing methods (Audit R13-1 #6)', () => {
    const moves: CostMove[] = [
      { id: 'p1', date: '2026-01-05', quantity: '10', value: '1000000' },
      { id: 's1', date: '2026-01-18', quantity: '-4', value: null },
      { id: 't1', date: '2026-02-04', quantity: '-3', value: null, sourceType: 'transfer' },
      { id: 't2', date: '2026-02-04', quantity: '3', value: null, sourceType: 'transfer' },
      { id: 'p2', date: '2026-03-02', quantity: '6', value: '750000' },
      { id: 's2', date: '2026-03-10', quantity: '-8', value: null },
      { id: 'r2', date: '2026-03-15', quantity: '2', value: null, returnOfMoveId: 's2' },
      { id: 'p3', date: '2026-04-01', quantity: '5', value: '700000' },
      { id: 'rev3', date: '2026-04-03', quantity: '-5', value: '-700000', sourceType: 'reversal', reversesMoveId: 'p3' },
      { id: 's3', date: '2026-05-12', quantity: '-3', value: null },
    ];
    const opening = { quantity: '2', value: '180000' };
    const openingLayers = [
      {
        sourceDate: '2025-12-15',
        sourceMoveId: 'open-1',
        remainingQuantity: '2',
        unitCost: '90000',
        remainingValue: '180000',
      },
    ];
    const monthsWithMoves = ['2026-01', '2026-03', '2026-04', '2026-05'] as const;

    for (const method of ['monthly_weighted_average', 'moving_average', 'fifo'] as const) {
      for (const scale of [0, 4] as const) {
        const opts = {
          scale,
          method,
          opening,
          ...(method === 'fifo' ? { openingLayers } : {}),
        };
        const folded = foldOpenMonthsWithLayers(moves, '2026-06', opts);
        // Balanced-transfer-only month 2026-02 is excluded from folded map; target upToMonth 2026-06 is present
        expect(folded.has('2026-02')).toBe(false);
        expect(folded.has('2026-06')).toBe(true);
        for (const m of [...monthsWithMoves, '2026-06']) {
          expect(folded.get(m)).toEqual(monthFiguresWithLayers(moves, m, opts));
        }
      }
    }

    // includeLayers: false omits intermediate FIFO layer snapshots while preserving identical figures & unpricedMove
    const noLayers = foldOpenMonthsWithLayers(moves, '2026-06', {
      scale: 0,
      method: 'fifo',
      includeLayers: false,
      opening,
      openingLayers,
    });
    for (const m of [...monthsWithMoves, '2026-06']) {
      const ref = monthFiguresWithLayers(moves, m, { scale: 0, method: 'fifo', opening, openingLayers });
      expect(noLayers.get(m)?.figures).toEqual(ref?.figures);
      expect(noLayers.get(m)?.unpricedMove).toEqual(ref?.unpricedMove);
      expect(noLayers.get(m)?.layers).toEqual([]);
    }

    // Empty moves without opening balance -> empty map
    expect(foldOpenMonthsWithLayers([], '2026-06').size).toBe(0);
  });

  it('tracks exact per-move unit costs under FIFO, moving average, and weighted average (#11700)', () => {
    const fifoMoves: CostMove[] = [
      { id: 'p1', date: '2026-10-01', quantity: '10', value: '1000000' },
      { id: 'p2', date: '2026-10-03', quantity: '10', value: '1500000' },
      { id: 'outA', date: '2026-10-05', quantity: '-10', value: null },
      { id: 'outB', date: '2026-10-06', quantity: '-10', value: null },
    ];
    const fifo = monthFiguresWithMoveCosts(fifoMoves, '2026-10', { method: 'fifo', scale: 4 });
    expect(fifo?.figures.unitCost).toBe('125000');
    expect(fifo?.moveUnitCosts.get('outA')).toBe('100000');
    expect(fifo?.moveUnitCosts.get('outB')).toBe('150000');

    // Multi-layer split issue: 4 @ 100k + 2 @ 150k = 700k / 6 = 116666.666666..., then 4 @ 150k.
    const splitMoves: CostMove[] = [
      { id: 'p1', date: '2026-10-01', quantity: '4', value: '400000' },
      { id: 'p2', date: '2026-10-02', quantity: '6', value: '900000' },
      { id: 'outA', date: '2026-10-05', quantity: '-6', value: null },
      { id: 'outB', date: '2026-10-06', quantity: '-4', value: null },
    ];
    const split = monthFiguresWithMoveCosts(splitMoves, '2026-10', { method: 'fifo', scale: 4 });
    expect(money(split?.moveUnitCosts.get('outA') ?? '0').toDecimalPlaces(6).toFixed()).toBe('116666.666667');
    expect(split?.moveUnitCosts.get('outB')).toBe('150000');

    // Intra-month shortfall covered by later receipt still assigns exact per-move cost.
    const shortfallMoves: CostMove[] = [
      { id: 'out1', date: '2026-10-02', quantity: '-5', value: null },
      { id: 'p1', date: '2026-10-08', quantity: '10', value: '1400000' },
    ];
    const covered = monthFiguresWithMoveCosts(shortfallMoves, '2026-10', { method: 'fifo', scale: 0 });
    expect(covered?.moveUnitCosts.get('out1')).toBe('140000');

    // Reversing a partial-shortfall FIFO issue nets strictly to zero with no inventory inflation.
    const shortfallRevMoves: CostMove[] = [
      { id: 'p1', date: '2026-10-01', quantity: '1', value: '100' },
      { id: 'out1', date: '2026-10-02', quantity: '-2', value: null },
      { id: 'rev1', date: '2026-10-03', quantity: '2', value: null, sourceType: 'reversal', reversesMoveId: 'out1' },
      { id: 'p2', date: '2026-10-04', quantity: '1', value: '300' },
    ];
    const shortfallRev = monthFiguresWithMoveCosts(shortfallRevMoves, '2026-10', { method: 'fifo', scale: 0 });
    expect(shortfallRev?.unpricedMove).toBe(false);
    expect(shortfallRev?.figures).toMatchObject({
      inQuantity: '2',
      inValue: '400',
      outQuantity: '0',
      outValue: '0',
      closingQuantity: '2',
      closingValue: '400',
    });

    // Same-day FIFO issue and linked void/reversal net strictly to zero (never fall back to queueAverage).
    const sameDayVoid = monthFiguresWithMoveCosts(
      [
        { id: 'p1', date: '2026-10-01', quantity: '10', value: '1000000' },
        { id: 'p2', date: '2026-10-02', quantity: '10', value: '1500000' },
        { id: 'out1', date: '2026-10-05', quantity: '-10', value: null },
        { id: 'rev1', date: '2026-10-05', quantity: '10', value: null, sourceType: 'reversal', reversesMoveId: 'out1' },
      ],
      '2026-10',
      { method: 'fifo', scale: 0 },
    );
    expect(sameDayVoid?.unpricedMove).toBe(false);
    expect(sameDayVoid?.figures).toMatchObject({
      outQuantity: '0',
      outValue: '0',
      closingQuantity: '20',
      closingValue: '2500000',
    });

    // Moving average: same-day sell -> void -> resell with a later different-price receipt gives identical
    // COGS (1,000) and closing (2,000) regardless of whether the voided sale's id sorts before or after the resale.
    for (const [idA, idB] of [
      ['a-sale', 'b-resale'],
      ['z-sale', 'b-resale'],
    ] as const) {
      const mavgSameDay = monthFiguresWithMoveCosts(
        [
          { id: idA, date: '2026-10-05', quantity: '-10', value: null },
          { id: 'rev-a', date: '2026-10-05', quantity: '10', value: null, sourceType: 'reversal', reversesMoveId: idA },
          { id: idB, date: '2026-10-05', quantity: '-10', value: null },
          { id: 'p-later', date: '2026-10-20', quantity: '10', value: '2000' },
        ],
        '2026-10',
        { method: 'moving_average', scale: 0, opening: { quantity: '10', value: '1000' } },
      );
      expect(mavgSameDay?.unpricedMove).toBe(false);
      expect(mavgSameDay?.figures).toMatchObject({
        outQuantity: '10',
        outValue: '1000',
        closingQuantity: '10',
        closingValue: '2000',
      });
    }

    // Full precision preserved in moveUnitCosts so reversing a large repeating-decimal issue loses 0 dong.
    const highQtyM1 = monthFiguresWithMoveCosts(
      [
        { id: 'p1', date: '2026-10-01', quantity: '3000000', value: '4000000' },
        { id: 'out1', date: '2026-10-02', quantity: '-3000000', value: null },
      ],
      '2026-10',
      { method: 'fifo', scale: 0 },
    );
    const highQtyM2 = monthFiguresWithMoveCosts(
      [{ id: 'rev1', date: '2026-11-01', quantity: '3000000', value: null, sourceType: 'reversal', reversesMoveId: 'out1' }],
      '2026-11',
      {
        method: 'fifo',
        scale: 0,
        opening: { quantity: '0', value: '0' },
        priorMoveUnitCosts: highQtyM1!.moveUnitCosts,
      },
    );
    expect(highQtyM2?.figures).toMatchObject({ outValue: '-4000000', closingValue: '4000000' });

    // Moving average assigns running average at each issue time.
    const movingMoves: CostMove[] = [
      { id: 'p1', date: '2026-10-01', quantity: '10', value: '1000000' },
      { id: 'outA', date: '2026-10-04', quantity: '-4', value: null },
      { id: 'p2', date: '2026-10-10', quantity: '10', value: '2000000' },
      { id: 'outB', date: '2026-10-15', quantity: '-6', value: null },
    ];
    const moving = monthFiguresWithMoveCosts(movingMoves, '2026-10', { method: 'moving_average', scale: 0 });
    expect(moving?.moveUnitCosts.get('outA')).toBe('100000');
    expect(moving?.moveUnitCosts.get('outB')).toBe('162500');
  });

  it('prices cross-period returns after an exhausted closed month using priorMoveUnitCosts across all 3 methods (#11700)', () => {
    const priorMoveUnitCosts = new Map<string, string>([['m1-out-a', '100000']]);
    const exhaustedOpening = { quantity: '0', value: '0' };
    const retMove: CostMove = {
      id: 'm2-ret-a',
      date: '2026-11-05',
      quantity: '4',
      value: null,
      sourceType: 'manual_return',
      returnOfMoveId: 'm1-out-a',
    };

    for (const method of ['monthly_weighted_average', 'moving_average', 'fifo'] as const) {
      const res = monthFiguresWithMoveCosts([retMove], '2026-11', {
        method,
        scale: 0,
        opening: exhaustedOpening,
        priorMoveUnitCosts,
      });
      expect(res?.unpricedMove).toBe(false);
      expect(res?.figures).toMatchObject({
        openingQuantity: '0',
        openingValue: '0',
        outQuantity: '-4',
        outValue: '-400000',
        closingQuantity: '4',
        closingValue: '400000',
        unitCost: '100000',
      });
      expect(res?.moveUnitCosts.get('m2-ret-a')).toBe('100000');
      if (method === 'fifo') {
        expect(res?.layers).toEqual([
          {
            sourceDate: '2026-11-05',
            sourceMoveId: 'm2-ret-a',
            remainingQuantity: '4',
            unitCost: '100000',
            remainingValue: '400000',
          },
        ]);
      }

      // Returning 4 and re-issuing all 4 in the same month keeps unitCost non-null and unpricedMove false.
      const netZero = monthFiguresWithMoveCosts(
        [retMove, { id: 'm2-out-b', date: '2026-11-10', quantity: '-4', value: null }],
        '2026-11',
        { method, scale: 0, opening: exhaustedOpening, priorMoveUnitCosts },
      );
      expect(netZero?.unpricedMove).toBe(false);
      expect(netZero?.figures).toMatchObject({
        outQuantity: '0',
        outValue: '0',
        closingQuantity: '0',
        closingValue: '0',
        unitCost: '100000',
      });

      // Returning 4 from prior month, issuing 2, then reversing that same-month issue succeeds under all 3 methods.
      const sameMonthRev = monthFiguresWithMoveCosts(
        [
          retMove,
          { id: 'm2-out-c', date: '2026-11-08', quantity: '-2', value: null },
          { id: 'm2-rev-c', date: '2026-11-09', quantity: '2', value: null, sourceType: 'reversal', reversesMoveId: 'm2-out-c' },
        ],
        '2026-11',
        { method, scale: 0, opening: exhaustedOpening, priorMoveUnitCosts },
      );
      expect(sameMonthRev?.unpricedMove).toBe(false);
      expect(sameMonthRev?.figures).toMatchObject({
        outQuantity: '-4',
        outValue: '-400000',
        closingQuantity: '4',
        closingValue: '400000',
      });

      // An unlinked manual positive move with zero opening still flags unpricedMove.
      const unlinked = monthFiguresWithMoveCosts(
        [{ id: 'm2-loose', date: '2026-11-05', quantity: '4', value: null, sourceType: 'manual' }],
        '2026-11',
        { method, scale: 0, opening: exhaustedOpening, priorMoveUnitCosts },
      );
      expect(unlinked?.unpricedMove).toBe(true);
    }

    // Weighted average zero-pool fallback MUST NOT run when pool < 0 (unreconciled purchase reversal).
    const negPool = monthFiguresWithMoveCosts(
      [
        { id: 'm2-rev-p', date: '2026-11-02', quantity: '-1', value: '-200', sourceType: 'reversal' },
        { id: 'm2-ret-1', date: '2026-11-05', quantity: '1', value: null, sourceType: 'sale_return', returnOfMoveId: 'm1-out-a' },
      ],
      '2026-11',
      {
        method: 'monthly_weighted_average',
        scale: 0,
        opening: exhaustedOpening,
        priorMoveUnitCosts: new Map([['m1-out-a', '150']]),
      },
    );
    expect(negPool?.unpricedMove).toBe(true);
    expect(negPool?.figures.unitCost).toBeNull();

    // Cross-period returns at a different cost from current stock must NOT distort display unitCost
    // (nor produce a negative unitCost) while keeping exact outValue / closingValue for GL COGS.
    for (const method of ['fifo', 'moving_average'] as const) {
      // Case 1: Opening 10 @ 200,000, issue 10, return 9 @ 10,000 from closed Month 1.
      // Net outQty = 1, outVal = 1,910,000, closing = 9 @ 90,000; display unitCost stays 200,000 (never 1,910,000).
      const highToLow = monthFiguresWithMoveCosts(
        [
          { id: 'm2-out', date: '2026-11-02', quantity: '-10', value: null },
          { id: 'm2-ret', date: '2026-11-05', quantity: '9', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-cheap' },
        ],
        '2026-11',
        {
          method,
          scale: 0,
          opening: { quantity: '10', value: '2000000' },
          ...(method === 'fifo'
            ? { openingLayers: [{ sourceDate: '2026-10-20', sourceMoveId: 'm1-p', remainingQuantity: '10', unitCost: '200000', remainingValue: '2000000' }] }
            : {}),
          priorMoveUnitCosts: new Map([['m1-cheap', '10000']]),
        },
      );
      expect(highToLow?.unpricedMove).toBe(false);
      expect(highToLow?.figures).toMatchObject({
        outQuantity: '1',
        outValue: '1910000',
        closingQuantity: '9',
        closingValue: '90000',
        unitCost: '200000',
      });

      // Case 2: Buy 10 @ 10,000, issue 5, return 4 @ 100,000 from closed Month 1.
      // Net outQty = 1, outVal = -350,000, closing = 9 @ 450,000; display unitCost stays 10,000 (never -350,000).
      const lowToHigh = monthFiguresWithMoveCosts(
        [
          { id: 'm2-p', date: '2026-11-01', quantity: '10', value: '100000' },
          { id: 'm2-out', date: '2026-11-02', quantity: '-5', value: null },
          { id: 'm2-ret', date: '2026-11-05', quantity: '4', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-expensive' },
        ],
        '2026-11',
        {
          method,
          scale: 0,
          opening: { quantity: '0', value: '0' },
          priorMoveUnitCosts: new Map([['m1-expensive', '100000']]),
        },
      );
      expect(lowToHigh?.unpricedMove).toBe(false);
      expect(lowToHigh?.figures).toMatchObject({
        outQuantity: '1',
        outValue: '-350000',
        closingQuantity: '9',
        closingValue: '450000',
        unitCost: '10000',
      });
    }
  });

  it('tracks cumulative returned cost on partial closed-period returns so rounding never exceeds original issued cost (#11832)', () => {
    // Month 1 closed FIFO issue of 2 units costing 100 + 101 = 201 VND (avg 100.5).
    const m1 = monthFiguresWithMoveCosts(
      [
        { id: 'm1-p1', date: '2026-10-01', quantity: '1', value: '100' },
        { id: 'm1-p2', date: '2026-10-02', quantity: '1', value: '101' },
        { id: 'm1-out', date: '2026-10-05', quantity: '-2', value: null },
      ],
      '2026-10',
      { method: 'fifo', scale: 0 },
    );
    expect(m1?.figures).toMatchObject({ outValue: '201', closingQuantity: '0', closingValue: '0' });
    expect(m1?.moveUnitCosts.get('m1-out')).toBe('100.5');

    // 1) Same-month partial returns (1 + 1) against closed-period 201 VND issue -> 101 + 100 = 201 VND exact (never 202).
    for (const method of ['fifo', 'moving_average', 'monthly_weighted_average'] as const) {
      const sameMonth = monthFiguresWithMoveCosts(
        [
          { id: 'm2-ret-1', date: '2026-11-05', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-out' },
          { id: 'm2-ret-2', date: '2026-11-10', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-out' },
        ],
        '2026-11',
        {
          method,
          scale: 0,
          opening: { quantity: '0', value: '0' },
          priorMoveUnitCosts: m1!.moveUnitCosts,
        },
      );
      expect(sameMonth?.unpricedMove).toBe(false);
      expect(sameMonth?.figures).toMatchObject({
        outQuantity: '-2',
        outValue: '-201',
        closingQuantity: '2',
        closingValue: '201',
      });
      if (method === 'fifo') {
        expect(sameMonth?.layers).toEqual([
          { sourceDate: '2026-11-05', sourceMoveId: 'm2-ret-1', remainingQuantity: '1', unitCost: '101', remainingValue: '101' },
          { sourceDate: '2026-11-10', sourceMoveId: 'm2-ret-2', remainingQuantity: '1', unitCost: '100', remainingValue: '100' },
        ]);
      }
    }

    // 2) Cross-month partial returns across two open months folded together (Month 2: 101, Month 3: 100 -> 201 exact).
    for (const method of ['fifo', 'moving_average', 'monthly_weighted_average'] as const) {
      const multiOpen = foldOpenMonthsWithLayers(
        [
          { id: 'm2-ret-1', date: '2026-11-05', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-out' },
          { id: 'm3-ret-2', date: '2026-12-05', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-out' },
        ],
        '2026-12',
        {
          method,
          scale: 0,
          opening: { quantity: '0', value: '0' },
          priorMoveUnitCosts: m1!.moveUnitCosts,
        },
      );
      expect(multiOpen.get('2026-11')?.figures).toMatchObject({ outValue: '-101', closingValue: '101' });
      expect(multiOpen.get('2026-12')?.figures).toMatchObject({ outValue: '-100', closingValue: '201' });
    }

    // 3) Cross-month partial returns when Month 2 is already closed (seeded via priorMoveReturns): Month 3 posts 100 -> 101 + 100 = 201 exact.
    for (const method of ['fifo', 'moving_average', 'monthly_weighted_average'] as const) {
      const m3AfterClosedM2 = monthFiguresWithMoveCosts(
        [{ id: 'm3-ret-2', date: '2026-12-05', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-out' }],
        '2026-12',
        {
          method,
          scale: 0,
          opening: { quantity: '1', value: '101' },
          ...(method === 'fifo'
            ? { openingLayers: [{ sourceDate: '2026-11-05', sourceMoveId: 'm2-ret-1', remainingQuantity: '1', unitCost: '101', remainingValue: '101' }] }
            : {}),
          priorMoveUnitCosts: m1!.moveUnitCosts,
          priorMoveReturns: new Map([['m1-out', { returnedQuantity: '1', returnedValue: '101' }]]),
        },
      );
      expect(m3AfterClosedM2?.unpricedMove).toBe(false);
      expect(m3AfterClosedM2?.figures).toMatchObject({
        openingQuantity: '1',
        openingValue: '101',
        outQuantity: '-1',
        outValue: '-100',
        closingQuantity: '2',
        closingValue: '201',
      });
    }

    // 4) 3-way partial returns with repeating fractions (100 / 3 = 33.3333...) across 0, 2, and 3-decimal currencies (VND, USD, KWD).
    const repeatingUnitCost = money('100').dividedBy(3).toFixed();
    for (const { scale, step1, step2, step3 } of [
      { scale: 0, step1: '33', step2: '34', step3: '33' },
      { scale: 2, step1: '33.33', step2: '33.34', step3: '33.33' },
      { scale: 3, step1: '33.333', step2: '33.334', step3: '33.333' },
    ]) {
      const sameMonth3Way = monthFiguresWithMoveCosts(
        [
          { id: 'r1', date: '2026-11-01', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-3' },
          { id: 'r2', date: '2026-11-02', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-3' },
          { id: 'r3', date: '2026-11-03', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-3' },
        ],
        '2026-11',
        {
          method: 'fifo',
          scale,
          opening: { quantity: '0', value: '0' },
          priorMoveUnitCosts: new Map([['m1-3', repeatingUnitCost]]),
        },
      );
      expect(sameMonth3Way?.figures).toMatchObject({ outValue: '-100', closingValue: '100' });
      expect(sameMonth3Way?.layers.map((l) => l.remainingValue)).toEqual([step1, step2, step3]);
    }

    // 5) Voiding a partial return resets cumulative tracking so subsequent returns still sum to exact 201 VND.
    const voidAndReturnAgain = monthFiguresWithMoveCosts(
      [
        { id: 'm2-ret-1', date: '2026-11-05', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-out' },
        { id: 'm2-void-1', date: '2026-11-06', quantity: '-1', value: null, sourceType: 'reversal', reversesMoveId: 'm2-ret-1' },
        { id: 'm2-ret-2', date: '2026-11-07', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-out' },
        { id: 'm2-ret-3', date: '2026-11-08', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-out' },
      ],
      '2026-11',
      {
        method: 'fifo',
        scale: 0,
        opening: { quantity: '0', value: '0' },
        priorMoveUnitCosts: m1!.moveUnitCosts,
      },
    );
    expect(voidAndReturnAgain?.figures).toMatchObject({ outQuantity: '-2', outValue: '-201', closingQuantity: '2', closingValue: '201' });
    expect(voidAndReturnAgain?.layers.map((l) => l.remainingValue)).toEqual(['101', '100']);

    // 6) Same-day void of a prior-period return followed by a replacement return runs the void first so cumulative rounding stays exact (100 VND).
    const sameDayVoidAndReplace = monthFiguresWithMoveCosts(
      [
        { id: 'm3-ret-new', date: '2026-12-05', quantity: '2', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-3' },
        { id: 'm3-void-r2', date: '2026-12-05', quantity: '-1', value: null, sourceType: 'reversal', reversesMoveId: 'm2-r2' },
      ],
      '2026-12',
      {
        method: 'fifo',
        scale: 0,
        opening: { quantity: '2', value: '67' },
        openingLayers: [
          { sourceDate: '2026-11-01', sourceMoveId: 'm2-r1', remainingQuantity: '1', unitCost: '33', remainingValue: '33' },
          { sourceDate: '2026-11-02', sourceMoveId: 'm2-r2', remainingQuantity: '1', unitCost: '34', remainingValue: '34' },
        ],
        priorMoveUnitCosts: new Map([
          ['m1-3', repeatingUnitCost],
          ['m2-r2', '34'],
        ]),
        priorMoveReturns: new Map([
          [
            'm1-3',
            {
              returnedQuantity: '2',
              returnedValue: '67',
              priorMoves: [
                { moveId: 'm2-r1', quantity: '1', value: '33' },
                { moveId: 'm2-r2', quantity: '1', value: '34' },
              ],
            },
          ],
        ]),
      },
    );
    expect(sameDayVoidAndReplace?.figures).toMatchObject({ closingQuantity: '3', closingValue: '100', outValue: '-33' });

    // 7) Monthly weighted average: same-month return + void after a prior return nets strictly to 0;
    //    multi-issue partial returns across open months sum to exact 402 VND (201 + 201).
    const mwaSameMonthVoid = monthFiguresWithMoveCosts(
      [
        { id: 'm3-ret', date: '2026-12-05', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-out' },
        { id: 'm3-void', date: '2026-12-06', quantity: '-1', value: null, sourceType: 'reversal', reversesMoveId: 'm3-ret' },
      ],
      '2026-12',
      {
        method: 'monthly_weighted_average',
        scale: 0,
        opening: { quantity: '1', value: '101' },
        priorMoveUnitCosts: m1!.moveUnitCosts,
        priorMoveReturns: new Map([['m1-out', { returnedQuantity: '1', returnedValue: '101' }]]),
      },
    );
    expect(mwaSameMonthVoid?.figures).toMatchObject({ outQuantity: '0', outValue: '0', closingQuantity: '1', closingValue: '101' });

    const mwaMultiIssue = foldOpenMonthsWithLayers(
      [
        { id: 'm2-ret-a', date: '2026-11-05', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-out-a' },
        { id: 'm2-ret-b', date: '2026-11-06', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-out-b' },
        { id: 'm3-ret-a', date: '2026-12-05', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-out-a' },
        { id: 'm3-ret-b', date: '2026-12-06', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-out-b' },
      ],
      '2026-12',
      {
        method: 'monthly_weighted_average',
        scale: 0,
        opening: { quantity: '0', value: '0' },
        priorMoveUnitCosts: new Map([
          ['m1-out-a', '100.5'],
          ['m1-out-b', '100.5'],
        ]),
      },
    );
    expect(mwaMultiIssue.get('2026-11')?.figures).toMatchObject({ outValue: '-201', closingValue: '201' });
    expect(mwaMultiIssue.get('2026-12')?.figures).toMatchObject({ outValue: '-201', closingValue: '402' });

    // 8) Legacy replay compatibility reproduces snapshots closed before #11832 (101 + 101 = 202).
    const legacyReplay = monthFiguresWithMoveCosts(
      [
        { id: 'm2-ret-1', date: '2026-11-05', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-out' },
        { id: 'm2-ret-2', date: '2026-11-10', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-out' },
      ],
      '2026-11',
      {
        method: 'fifo',
        scale: 0,
        opening: { quantity: '0', value: '0' },
        priorMoveUnitCosts: m1!.moveUnitCosts,
        legacyPerReturnRounding: true,
      },
    );
    expect(legacyReplay?.figures).toMatchObject({ outValue: '-202', closingValue: '202' });

    // 9) MWA same-month return followed by a later-month return restores exact 201 VND (no 1 VND stranded in COGS).
    const mwaSameThenLater = foldOpenMonthsWithLayers(
      [
        { id: 'm1-out-w', date: '2026-10-05', quantity: '-2', value: null },
        { id: 'm1-ret-w', date: '2026-10-10', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-out-w' },
        { id: 'm2-ret-w', date: '2026-11-05', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-out-w' },
      ],
      '2026-11',
      {
        method: 'monthly_weighted_average',
        scale: 0,
        opening: { quantity: '2', value: '201' },
      },
    );
    expect(mwaSameThenLater.get('2026-10')?.figures).toMatchObject({ outValue: '101', closingValue: '100' });
    expect(mwaSameThenLater.get('2026-11')?.figures).toMatchObject({ outValue: '-101', closingValue: '201' });

    // 10) Legacy replay restores pre-#11832 same-day priority for moving-average closed months (issue before void by id -> 333).
    const legacyMaSameDay = monthFiguresWithMoveCosts(
      [
        { id: 'a-issue', date: '2026-11-05', quantity: '-1', value: null },
        { id: 'b-void', date: '2026-11-05', quantity: '-1', value: null, sourceType: 'reversal', reversesMoveId: 'm1-ret' },
      ],
      '2026-11',
      {
        method: 'moving_average',
        scale: 0,
        opening: { quantity: '3', value: '400' },
        priorMoveUnitCosts: new Map([['m1-ret', '200']]),
        legacyPerReturnRounding: true,
      },
    );
    expect(legacyMaSameDay?.figures).toMatchObject({ outValue: '333', closingValue: '67' });

    // 11) FIFO shortfall return branch records restored (qty, val) in returnTracking so subsequent partial returns stay exact (201 VND).
    const fifoShortfallReturns = monthFiguresWithMoveCosts(
      [
        { id: 'sf-out', date: '2026-11-02', quantity: '-3', value: null },
        { id: 'sf-ret-1', date: '2026-11-05', quantity: '2', value: null, sourceType: 'manual_return', returnOfMoveId: 'sf-out' },
        { id: 'sf-ret-2', date: '2026-11-06', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'sf-out' },
      ],
      '2026-11',
      {
        method: 'fifo',
        scale: 0,
        opening: { quantity: '2', value: '201' },
        openingLayers: [
          { sourceDate: '2026-10-01', sourceMoveId: 'p1', remainingQuantity: '1', unitCost: '100', remainingValue: '100' },
          { sourceDate: '2026-10-02', sourceMoveId: 'p2', remainingQuantity: '1', unitCost: '101', remainingValue: '101' },
        ],
      },
    );
    expect(fifoShortfallReturns?.figures).toMatchObject({ outQuantity: '0', outValue: '0', closingQuantity: '2', closingValue: '201' });
    expect(fifoShortfallReturns?.returnMoveRecords?.get('sf-ret-1')).toEqual({ linkedId: 'sf-out', quantity: '1', value: '101' });
    expect(fifoShortfallReturns?.returnMoveRecords?.get('sf-ret-2')).toEqual({ linkedId: 'sf-out', quantity: '1', value: '100' });

    // 12) Voiding a prior FIFO return when stock on hand only partially covers the void (shortfall)
    //     deducts the full voided return from returnTracking so a subsequent replacement return is priced at 101, never 201.
    const voidWithShortfall = monthFiguresWithMoveCosts(
      [
        { id: 'm3-void', date: '2026-12-02', quantity: '-2', value: null, sourceType: 'reversal', reversesMoveId: 'm2-ret-all' },
        { id: 'm3-buy', date: '2026-12-05', quantity: '1', value: '900' },
        { id: 'm3-ret-rep', date: '2026-12-10', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-out' },
      ],
      '2026-12',
      {
        method: 'fifo',
        scale: 0,
        opening: { quantity: '1', value: '900' },
        openingLayers: [{ sourceDate: '2026-11-20', sourceMoveId: 'm2-p', remainingQuantity: '1', unitCost: '900', remainingValue: '900' }],
        priorMoveUnitCosts: new Map([['m1-out', '100.5']]),
        priorMoveReturns: new Map([
          [
            'm1-out',
            {
              returnedQuantity: '2',
              returnedValue: '201',
              priorMoves: [{ moveId: 'm2-ret-all', quantity: '2', value: '201' }],
            },
          ],
        ]),
      },
    );
    expect(voidWithShortfall?.returnMoveRecords?.get('m3-ret-rep')).toEqual({ linkedId: 'm1-out', quantity: '1', value: '101' });
    expect(voidWithShortfall?.figures).toMatchObject({ closingQuantity: '1', closingValue: '101' });
  });
});
