// SPDX-License-Identifier: AGPL-3.0-only
// The close of a month of stock (#2513): the cost per item to the last dong, the entry that posts it and why it balances, a negative item blocking the close, the cost coming back
// into stock, several stock accounts, and a month that opens with the balance of a closed one. Pure; the moves are made in code.
import { describe, expect, it } from 'vitest';
import { money } from '@ludy/l10n-vn';
import { closeDescription, closeMonth, monthEnd, type CloseItem } from '../src/domain/stock-close.ts';

const item = (code: string, moves: CloseItem['moves'], extra: Partial<CloseItem> = {}): CloseItem => ({ itemId: `id-${code}`, code, name: `Hàng ${code}`, unit: 'cái', stockAccount: '156', moves, ...extra });

describe('the cost of a closed month', () => {
  it('prices what left at the month\'s average of two receipts at two prices, to the last dong, and the entry balances', () => {
    // Ten in at 100,000 each, four out, ten more in at 130,000 each, six out: the average is 2,300,000 / 20 = 115,000, so the ten that left cost 1,150,000.
    const result = closeMonth(
      [
        item('QC', [
          { date: '2026-10-02', quantity: '10', value: '1000000' },
          { date: '2026-10-05', quantity: '-4', value: null },
          { date: '2026-10-12', quantity: '10', value: '1300000' },
          { date: '2026-10-20', quantity: '-6', value: null },
        ]),
      ],
      '2026-10',
    );
    expect(result.items[0]).toMatchObject({ openingQuantity: '0', inQuantity: '20', inValue: '2300000', outQuantity: '10', outValue: '1150000', closingQuantity: '10', closingValue: '1150000', unitCost: '115000' });
    expect(result.lines).toEqual([
      { account: '156', debit: '0', credit: '1150000' },
      { account: '632', debit: '1150000', credit: '0' },
    ]);
    expect(result.total).toBe('1150000');
    expect(result.negative).toEqual([]);
  });

  it('rounds what left to a whole dong and leaves the rest in the closing value, so opening plus in less out is closing', () => {
    // Three in for 100: a third of 100 is 33.33; one out costs 33 and the two left are worth 67.
    const result = closeMonth([item('A', [{ date: '2026-10-02', quantity: '3', value: '100' }, { date: '2026-10-03', quantity: '-1', value: null }])], '2026-10');
    expect(result.items[0]).toMatchObject({ outValue: '33', closingValue: '67', closingQuantity: '2' });
    expect(money(result.items[0]?.inValue ?? '0').minus(result.items[0]?.outValue ?? '0').toFixed()).toBe(result.items[0]?.closingValue);
    expect(result.lines).toEqual([
      { account: '156', debit: '0', credit: '33' },
      { account: '632', debit: '33', credit: '0' },
    ]);
  });

  it('names an item below zero at the end of the month, which blocks the close', () => {
    const result = closeMonth([item('OK', [{ date: '2026-10-02', quantity: '5', value: '500' }]), item('NEG', [{ date: '2026-10-02', quantity: '2', value: '200' }, { date: '2026-10-09', quantity: '-5', value: null }])], '2026-10');
    expect(result.negative).toEqual([{ itemId: 'id-NEG', code: 'NEG', name: 'Hàng NEG', closingQuantity: '-3' }]);
  });

  it('takes cost back into stock when more came back than left: the sides swap and 632 takes the credit', () => {
    // Seven on hand at 100 each from an earlier month; three come back from a sale of that month: the cost of goods sold falls by 300.
    const result = closeMonth([item('R', [{ date: '2026-11-04', quantity: '3', value: null }], { opening: { quantity: '7', value: '700' } })], '2026-11');
    expect(result.items[0]).toMatchObject({ openingQuantity: '7', openingValue: '700', outQuantity: '-3', outValue: '-300', closingQuantity: '10', closingValue: '1000' });
    expect(result.lines).toEqual([
      { account: '156', debit: '300', credit: '0' },
      { account: '632', debit: '0', credit: '300' },
    ]);
    expect(result.total).toBe('300');
  });

  it('keeps one line per stock account and lets 632 take the balance of them all', () => {
    const result = closeMonth(
      [
        item('A', [{ date: '2026-10-02', quantity: '10', value: '1000' }, { date: '2026-10-03', quantity: '-5', value: null }]),
        item('B', [{ date: '2026-10-02', quantity: '4', value: '800' }, { date: '2026-10-03', quantity: '-1', value: null }], { stockAccount: '156.HK' }),
        item('C', [{ date: '2026-10-02', quantity: '2', value: '400' }, { date: '2026-10-04', quantity: '-2', value: null }]),
      ],
      '2026-10',
    );
    // A: 5 x 100 = 500, C: 2 x 200 = 400, both on 156 (900); B: 1 x 200 on 156.HK.
    expect(result.lines).toEqual([
      { account: '156', debit: '0', credit: '900' },
      { account: '156.HK', debit: '0', credit: '200' },
      { account: '632', debit: '1100', credit: '0' },
    ]);
    expect(result.total).toBe('1100');
  });

  it('proposes no entry for a month in which nothing left, and carries the balance of an item with no move', () => {
    const result = closeMonth([item('A', [{ date: '2026-10-02', quantity: '10', value: '1000' }]), item('B', [], { opening: { quantity: '4', value: '400' } }), item('NOTHING', [])], '2026-10');
    expect(result.lines).toEqual([]);
    expect(result.total).toBe('0');
    expect(result.items.map((i) => i.code)).toEqual(['A', 'B']);
    expect(result.items[1]).toMatchObject({ openingQuantity: '4', closingQuantity: '4', closingValue: '400', inQuantity: '0' });
  });

  it('names the items that moved with no value to price them at, and not an item priced from its opening or a purchase', () => {
    // Ten entered by hand and four out: nothing to average over, so what left would cost zero. A purchase or an opening value gives a price.
    const result = closeMonth(
      [
        item('LOOSE', [{ date: '2026-10-02', quantity: '10', value: null }, { date: '2026-10-05', quantity: '-4', value: null }]),
        item('BOUGHT', [{ date: '2026-10-02', quantity: '10', value: '1000' }, { date: '2026-10-05', quantity: '-4', value: null }]),
        item('OPENED', [{ date: '2026-10-05', quantity: '-1', value: null }], { opening: { quantity: '4', value: '400' } }),
        item('RETURNED', [{ date: '2026-10-05', quantity: '2', value: null }]),
        // A return and a shipment of the same quantity cancel out, and the shipment is still costed at zero.
        item('OFFSET', [{ date: '2026-10-05', quantity: '5', value: null }, { date: '2026-10-09', quantity: '-5', value: null }]),
      ],
      '2026-10',
    );
    expect(result.unpriced.map((u) => [u.code, u.outQuantity])).toEqual([
      ['LOOSE', '-6'],
      ['RETURNED', '-2'],
      ['OFFSET', '0'],
    ]);
  });

  it('writes the voucher date and description of a month', () => {
    expect(monthEnd('2026-02')).toBe('2026-02-28');
    expect(monthEnd('2028-02')).toBe('2028-02-29');
    expect(monthEnd('2026-12')).toBe('2026-12-31');
    expect(closeDescription('2026-10')).toBe('Giá vốn hàng bán tháng 10/2026 (đóng sổ kho)');
  });

  it('closes a month under moving_average and fifo with distinct COGS entries and FIFO closing layers (#7039)', () => {
    const moves = [
      { id: 'p1', date: '2026-10-02', quantity: '10', value: '1000000' },
      { id: 's1', date: '2026-10-05', quantity: '-4', value: null },
      { id: 'p2', date: '2026-10-12', quantity: '10', value: '2000000' },
      { id: 's2', date: '2026-10-20', quantity: '-6', value: null },
    ];
    const moving = closeMonth([item('A', moves)], '2026-10', 'moving_average');
    expect(moving.costingMethod).toBe('moving_average');
    expect(moving.total).toBe('1375000');
    expect(moving.items[0]?.layers).toEqual([]);
    expect(moving.lines).toEqual([
      { account: '156', debit: '0', credit: '1375000' },
      { account: '632', debit: '1375000', credit: '0' },
    ]);

    const fifo = closeMonth([item('A', moves)], '2026-10', 'fifo');
    expect(fifo.costingMethod).toBe('fifo');
    // FIFO consumes all 10 from p1 (1,000,000), leaving 10 from p2 (2,000,000).
    expect(fifo.total).toBe('1000000');
    expect(fifo.items[0]?.closingValue).toBe('2000000');
    expect(fifo.items[0]?.layers).toEqual([
      { sourceDate: '2026-10-12', sourceMoveId: 'p2', remainingQuantity: '10', unitCost: '200000', remainingValue: '2000000' },
    ]);
    expect(fifo.lines).toEqual([
      { account: '156', debit: '0', credit: '1000000' },
      { account: '632', debit: '1000000', credit: '0' },
    ]);
  });

  it('closes month 2 cleanly after an exhausted closed month 1 when returning against a prior move (#11700)', () => {
    const priorMoveUnitCosts = new Map<string, string>([['m1-out-a', '100000']]);
    const retMove = {
      id: 'm2-ret-a',
      date: '2026-11-05',
      quantity: '4',
      value: null,
      sourceType: 'manual_return',
      returnOfMoveId: 'm1-out-a',
    };

    for (const method of ['monthly_weighted_average', 'moving_average', 'fifo'] as const) {
      const closed = closeMonth(
        [item('A', [retMove], { opening: { quantity: '0', value: '0' }, priorMoveUnitCosts })],
        '2026-11',
        method,
      );
      expect(closed.unpriced).toEqual([]);
      expect(closed.negative).toEqual([]);
      expect(closed.lines).toEqual([
        { account: '156', debit: '400000', credit: '0' },
        { account: '632', debit: '0', credit: '400000' },
      ]);
      expect(closed.items[0]).toMatchObject({
        outQuantity: '-4',
        outValue: '-400000',
        closingQuantity: '4',
        closingValue: '400000',
        unitCost: '100000',
      });

      // Returning 4 and re-issuing all 4 in the same month closes empty with zero unpriced items.
      const netZero = closeMonth(
        [
          item(
            'A',
            [retMove, { id: 'm2-out-b', date: '2026-11-10', quantity: '-4', value: null }],
            { opening: { quantity: '0', value: '0' }, priorMoveUnitCosts },
          ),
        ],
        '2026-11',
        method,
      );
      expect(netZero.unpriced).toEqual([]);
      expect(netZero.lines).toEqual([]);

      // Unlinked manual positive move with zero opening still triggers unpriced.
      const unlinked = closeMonth(
        [item('A', [{ id: 'm2-loose', date: '2026-11-05', quantity: '4', value: null }], { opening: { quantity: '0', value: '0' } })],
        '2026-11',
        method,
      );
      expect(unlinked.unpriced).toHaveLength(1);
    }

    // Same-day return + count shortage AND full count write-off close cleanly across all 3 methods
    // with zero double-counting under FIFO and zero STOCK_CLOSE_UNPRICED under weighted average.
    for (const method of ['monthly_weighted_average', 'moving_average', 'fifo'] as const) {
      const sameDayPartialCount = closeMonth(
        [
          item(
            'A',
            [
              retMove,
              { id: 'm2-cnt-same', date: '2026-11-05', quantity: '-1', value: '-100000', sourceType: 'count' },
            ],
            { opening: { quantity: '0', value: '0' }, priorMoveUnitCosts },
          ),
        ],
        '2026-11',
        method,
      );
      expect(sameDayPartialCount.unpriced).toEqual([]);
      expect(sameDayPartialCount.items[0]).toMatchObject({
        inQuantity: '-1',
        inValue: '-100000',
        outQuantity: '-4',
        outValue: '-400000',
        closingQuantity: '3',
        closingValue: '300000',
        unitCost: '100000',
      });
      if (method === 'fifo') {
        expect(sameDayPartialCount.items[0]?.layers).toEqual([
          {
            sourceDate: '2026-11-05',
            sourceMoveId: 'm2-ret-a',
            remainingQuantity: '3',
            unitCost: '100000',
            remainingValue: '300000',
          },
        ]);
      }

      const fullCountWriteOff = closeMonth(
        [
          item(
            'A',
            [
              retMove,
              { id: 'm2-cnt-full', date: '2026-11-05', quantity: '-4', value: '-400000', sourceType: 'count' },
            ],
            { opening: { quantity: '0', value: '0' }, priorMoveUnitCosts },
          ),
        ],
        '2026-11',
        method,
      );
      expect(fullCountWriteOff.unpriced).toEqual([]);
      expect(fullCountWriteOff.items[0]).toMatchObject({
        inQuantity: '-4',
        inValue: '-400000',
        outQuantity: '-4',
        outValue: '-400000',
        closingQuantity: '0',
        closingValue: '0',
        unitCost: '100000',
      });

      // Repeating-decimal full write-off (both round-down 1,000,000/3 -> 333,333 and round-up 1,000,001/3 -> 333,334).
      for (const [unitCostStr, roundedCountVal] of [
        ['333333.33333333333333', '-333333'],
        ['333333.66666666666667', '-333334'],
      ] as const) {
        const repWriteOff = closeMonth(
          [
            item(
              'A',
              [
                { id: 'm2-ret-rep', date: '2026-11-05', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-rep' },
                { id: 'm2-cnt-rep', date: '2026-11-05', quantity: '-1', value: roundedCountVal, sourceType: 'count' },
              ],
              { opening: { quantity: '0', value: '0' }, priorMoveUnitCosts: new Map([['m1-rep', unitCostStr]]) },
            ),
          ],
          '2026-11',
          method,
        );
        expect(repWriteOff.unpriced).toEqual([]);
        expect(repWriteOff.items[0]).toMatchObject({
          closingQuantity: '0',
          closingValue: '0',
          outValue: roundedCountVal,
        });
      }
    }

    // Non-zero opening (5 @ 100k) + linked return (4 @ 100k) + count shortage (-8 / -800k) pushing pool < 0
    // still closes cleanly under weighted average at 100k (1 unit @ 100k closing).
    const nonZeroCountShortage = closeMonth(
      [
        item(
          'A',
          [
            retMove,
            { id: 'm2-cnt-8', date: '2026-11-10', quantity: '-8', value: '-800000', sourceType: 'count' },
          ],
          { opening: { quantity: '5', value: '500000' }, priorMoveUnitCosts },
        ),
      ],
      '2026-11',
      'monthly_weighted_average',
    );
    expect(nonZeroCountShortage.unpriced).toEqual([]);
    expect(nonZeroCountShortage.items[0]).toMatchObject({
      openingQuantity: '5',
      openingValue: '500000',
      inQuantity: '-8',
      inValue: '-800000',
      outQuantity: '-4',
      outValue: '-400000',
      closingQuantity: '1',
      closingValue: '100000',
      unitCost: '100000',
    });

    // Weighted-average: return 4 @ 100 + count shortage -4 / -400 + later purchase at 200 (both below
    // and above count shortage qty: 3 @ 200 = 600 and 5 @ 200 = 1000) values closing at exact purchase cost.
    for (const [buyQty, buyVal] of [
      ['3', '600'],
      ['5', '1000'],
    ] as const) {
      const withLaterPurchase = closeMonth(
        [
          item(
            'A',
            [
              { id: 'm2-ret-4', date: '2026-11-05', quantity: '4', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-100' },
              { id: 'm2-cnt-4', date: '2026-11-10', quantity: '-4', value: '-400', sourceType: 'count' },
              { id: 'm2-buy', date: '2026-11-20', quantity: buyQty, value: buyVal },
            ],
            { opening: { quantity: '0', value: '0' }, priorMoveUnitCosts: new Map([['m1-100', '100']]) },
          ),
        ],
        '2026-11',
        'monthly_weighted_average',
      );
      expect(withLaterPurchase.unpriced).toEqual([]);
      expect(withLaterPurchase.items[0]).toMatchObject({
        outQuantity: '-4',
        outValue: '-400',
        closingQuantity: buyQty,
        closingValue: buyVal,
      });

      // Issuing all remaining purchased stock closes cleanly to exact 0 quantity and 0 value (no stranded value).
      const exhaustedPurchase = closeMonth(
        [
          item(
            'A',
            [
              { id: 'm2-ret-4', date: '2026-11-05', quantity: '4', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-100' },
              { id: 'm2-cnt-4', date: '2026-11-10', quantity: '-4', value: '-400', sourceType: 'count' },
              { id: 'm2-buy', date: '2026-11-20', quantity: buyQty, value: buyVal },
              { id: 'm2-out', date: '2026-11-25', quantity: `-${buyQty}`, value: null },
            ],
            { opening: { quantity: '0', value: '0' }, priorMoveUnitCosts: new Map([['m1-100', '100']]) },
          ),
        ],
        '2026-11',
        'monthly_weighted_average',
      );
      expect(exhaustedPurchase.unpriced).toEqual([]);
      expect(exhaustedPurchase.items[0]).toMatchObject({
        closingQuantity: '0',
        closingValue: '0',
        unitCost: '200',
      });
    }

    // Opening 10 @ 100 + linked return 5 @ 10 + count -5 / -500 + issue all 10 closes at exact 0 value (never negative).
    const exhaustedMixed = closeMonth(
      [
        item(
          'A',
          [
            { id: 'm2-ret-5', date: '2026-11-05', quantity: '5', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-10' },
            { id: 'm2-cnt-5', date: '2026-11-10', quantity: '-5', value: '-500', sourceType: 'count' },
            { id: 'm2-out-10', date: '2026-11-20', quantity: '-10', value: null },
          ],
          { opening: { quantity: '10', value: '1000' }, priorMoveUnitCosts: new Map([['m1-10', '10']]) },
        ),
      ],
      '2026-11',
      'monthly_weighted_average',
    );
    expect(exhaustedMixed.unpriced).toEqual([]);
    expect(exhaustedMixed.items[0]).toMatchObject({
      outQuantity: '5',
      outValue: '500',
      closingQuantity: '0',
      closingValue: '0',
      unitCost: '55',
    });

    // Unified weighted-average basis with count shortage on mixed-cost linked return:
    // 1) Opening 10 @ 100 + linked return 5 @ 10 (unified avg = 1050/15 = 70), count -11 @ 70 (-770) -> closing 4 @ 280.
    const unifiedLowRet = closeMonth(
      [
        item(
          'A',
          [
            { id: 'm2-ret-5', date: '2026-11-05', quantity: '5', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-10' },
            { id: 'm2-cnt-11', date: '2026-11-10', quantity: '-11', value: '-770', sourceType: 'count' },
          ],
          { opening: { quantity: '10', value: '1000' }, priorMoveUnitCosts: new Map([['m1-10', '10']]) },
        ),
      ],
      '2026-11',
      'monthly_weighted_average',
    );
    expect(unifiedLowRet.unpriced).toEqual([]);
    expect(unifiedLowRet.items[0]).toMatchObject({ closingQuantity: '4', closingValue: '280', unitCost: '70' });

    // 2) Opening 10 @ 100 + linked return 5 @ 1000 (unified avg = 6000/15 = 400), count -15 @ 400 (-6000) -> closing 0 @ 0.
    const unifiedHighRet = closeMonth(
      [
        item(
          'A',
          [
            { id: 'm2-ret-5h', date: '2026-11-05', quantity: '5', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-1000' },
            { id: 'm2-cnt-15', date: '2026-11-10', quantity: '-15', value: '-6000', sourceType: 'count' },
          ],
          { opening: { quantity: '10', value: '1000' }, priorMoveUnitCosts: new Map([['m1-1000', '1000']]) },
        ),
      ],
      '2026-11',
      'monthly_weighted_average',
    );
    expect(unifiedHighRet.unpriced).toEqual([]);
    expect(unifiedHighRet.items[0]).toMatchObject({ closingQuantity: '0', closingValue: '0', unitCost: '400' });

    // 3) Corrupted/mismatched count shortage (-1100 vs 1050 pool) driving closing value negative is REFUSED as unpriced.
    const mismatchedCountNeg = closeMonth(
      [
        item(
          'A',
          [
            { id: 'm2-ret-5', date: '2026-11-05', quantity: '5', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-10' },
            { id: 'm2-cnt-bad', date: '2026-11-10', quantity: '-11', value: '-1100', sourceType: 'count' },
          ],
          { opening: { quantity: '10', value: '1000' }, priorMoveUnitCosts: new Map([['m1-10', '10']]) },
        ),
      ],
      '2026-11',
      'monthly_weighted_average',
    );
    expect(mismatchedCountNeg.unpriced).toHaveLength(1);

    // 4) Stranded value on zero stock (opening 10 @ 100 + return 5 @ 1000 + mismatched count -15 / -1500) is REFUSED.
    const strandedZero = closeMonth(
      [
        item(
          'A',
          [
            { id: 'm2-ret-5h', date: '2026-11-05', quantity: '5', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-1000' },
            { id: 'm2-cnt-15bad', date: '2026-11-10', quantity: '-15', value: '-1500', sourceType: 'count' },
          ],
          { opening: { quantity: '10', value: '1000' }, priorMoveUnitCosts: new Map([['m1-1000', '1000']]) },
        ),
      ],
      '2026-11',
      'monthly_weighted_average',
    );
    expect(strandedZero.unpriced).toHaveLength(1);

    // 5) Moving-average temporary mid-month oversell resolved by a later receipt closes cleanly without STOCK_CLOSE_UNPRICED.
    const mavgOversell = closeMonth(
      [
        item('A', [
          { id: 'p1', date: '2026-11-01', quantity: '10', value: '1000' },
          { id: 's1', date: '2026-11-05', quantity: '-15', value: null },
          { id: 'p2', date: '2026-11-10', quantity: '5', value: '1000' },
        ]),
      ],
      '2026-11',
      'moving_average',
    );
    expect(mavgOversell.unpriced).toEqual([]);
    expect(mavgOversell.negative).toEqual([]);

    // 6) Weighted-average full return + full purchase reversal (10 @ 100 returned and -10 / -1000 reversed) closes at 0.
    const fullRevCancel = closeMonth(
      [
        item(
          'A',
          [
            { id: 'm2-ret-10', date: '2026-11-05', quantity: '10', value: null, sourceType: 'sale_return', returnOfMoveId: 'm1-s10' },
            { id: 'm2-rev-p10', date: '2026-11-06', quantity: '-10', value: '-1000', sourceType: 'reversal' },
          ],
          { opening: { quantity: '0', value: '0' }, priorMoveUnitCosts: new Map([['m1-s10', '100']]) },
        ),
      ],
      '2026-11',
      'monthly_weighted_average',
    );
    expect(fullRevCancel.unpriced).toEqual([]);
    expect(fullRevCancel.items[0]).toMatchObject({ closingQuantity: '0', closingValue: '0', outValue: '-1000' });

    // 7) Voiding a cross-period return nets strictly to zero across all 3 methods (no phantom COGS),
    //    even when opening stock has a completely different unit cost (100 vs return cost 10).
    for (const method of ['monthly_weighted_average', 'moving_average', 'fifo'] as const) {
      const returnThenVoid = closeMonth(
        [
          item(
            'A',
            [
              { id: 'm2-ret-5', date: '2026-11-05', quantity: '5', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-10' },
              { id: 'm2-void-5', date: '2026-11-06', quantity: '-5', value: null, sourceType: 'reversal', reversesMoveId: 'm2-ret-5' },
            ],
            {
              opening: { quantity: '10', value: '1000' },
              ...(method === 'fifo'
                ? { openingLayers: [{ sourceDate: '2026-10-01', sourceMoveId: 'm1-p', remainingQuantity: '10', unitCost: '100', remainingValue: '1000' }] }
                : {}),
              priorMoveUnitCosts: new Map([['m1-10', '10']]),
            },
          ),
        ],
        '2026-11',
        method,
      );
      expect(returnThenVoid.unpriced).toEqual([]);
      expect(returnThenVoid.lines).toEqual([]);
      expect(returnThenVoid.items[0]).toMatchObject({
        outQuantity: '0',
        outValue: '0',
        closingQuantity: '10',
        closingValue: '1000',
        unitCost: '100',
      });

      // Fully voided return on an empty pool also closes cleanly at 0 (not STOCK_CLOSE_UNPRICED).
      const emptyPoolVoid = closeMonth(
        [
          item(
            'A',
            [
              { id: 'm2-ret-5', date: '2026-11-05', quantity: '5', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-10' },
              { id: 'm2-void-5', date: '2026-11-05', quantity: '-5', value: null, sourceType: 'reversal', reversesMoveId: 'm2-ret-5' },
            ],
            { opening: { quantity: '0', value: '0' }, priorMoveUnitCosts: new Map([['m1-10', '10']]) },
          ),
        ],
        '2026-11',
        method,
      );
      expect(emptyPoolVoid.unpriced).toEqual([]);
      expect(emptyPoolVoid.lines).toEqual([]);
      expect(emptyPoolVoid.items[0]).toMatchObject({
        outQuantity: '0',
        outValue: '0',
        closingQuantity: '0',
        closingValue: '0',
      });

      // Blended cross-month void emptying stock (both purchase > return cost and return > purchase cost):
      // Feb buys 5, returns 5 at a different prior cost, issues 5, closes; Mar voids the Feb return.
      for (const scenario of [
        { buyVal: '1000', retCost: '100' }, // bought @ 200, returned @ 100
        { buyVal: '50', retCost: '100' }, // bought @ 10, returned @ 100
      ]) {
        const feb = closeMonth(
          [
            item(
              'A',
              [
                { id: 'feb-buy', date: '2026-02-01', quantity: '5', value: scenario.buyVal },
                { id: 'feb-ret', date: '2026-02-05', quantity: '5', value: null, sourceType: 'manual_return', returnOfMoveId: 'jan-out' },
                { id: 'feb-iss', date: '2026-02-10', quantity: '-5', value: null },
              ],
              { opening: { quantity: '0', value: '0' }, priorMoveUnitCosts: new Map([['jan-out', scenario.retCost]]) },
            ),
          ],
          '2026-02',
          method,
        );
        expect(feb.unpriced).toEqual([]);
        const febItem = feb.items[0]!;
        const mar = closeMonth(
          [
            item(
              'A',
              [{ id: 'mar-void', date: '2026-03-05', quantity: '-5', value: null, sourceType: 'reversal', reversesMoveId: 'feb-ret' }],
              {
                opening: { quantity: febItem.closingQuantity, value: febItem.closingValue },
                ...(method === 'fifo' ? { openingLayers: febItem.layers } : {}),
                priorMoveUnitCosts: new Map([['feb-ret', scenario.retCost]]),
              },
            ),
          ],
          '2026-03',
          method,
        );
        expect(mar.unpriced).toEqual([]);
        expect(mar.negative).toEqual([]);
        expect(mar.items[0]).toMatchObject({ closingQuantity: '0', closingValue: '0' });

        // Same-month blended issue between return and void also empties cleanly at 0/0.
        const sameMonthBlended = closeMonth(
          [
            item(
              'A',
              [
                { id: 'sm-buy', date: '2026-02-01', quantity: '5', value: scenario.buyVal },
                { id: 'sm-ret', date: '2026-02-05', quantity: '5', value: null, sourceType: 'manual_return', returnOfMoveId: 'jan-out' },
                { id: 'sm-iss', date: '2026-02-10', quantity: '-5', value: null },
                { id: 'sm-void', date: '2026-02-15', quantity: '-5', value: null, sourceType: 'reversal', reversesMoveId: 'sm-ret' },
              ],
              { opening: { quantity: '0', value: '0' }, priorMoveUnitCosts: new Map([['jan-out', scenario.retCost]]) },
            ),
          ],
          '2026-02',
          method,
        );
        expect(sameMonthBlended.unpriced).toEqual([]);
        expect(sameMonthBlended.negative).toEqual([]);
        expect(sameMonthBlended.items[0]).toMatchObject({ closingQuantity: '0', closingValue: '0', outValue: scenario.buyVal });
      }

      // Blended cross-month void leaving 1 unit on hand when return cost (100) exceeds purchase cost (10):
      // never drives closingValue negative or triggers STOCK_CLOSE_UNPRICED.
      const febPartial = closeMonth(
        [
          item(
            'A',
            [
              { id: 'fp-buy', date: '2026-02-01', quantity: '5', value: '50' },
              { id: 'fp-ret', date: '2026-02-05', quantity: '5', value: null, sourceType: 'manual_return', returnOfMoveId: 'jan-out' },
              { id: 'fp-iss', date: '2026-02-10', quantity: '-4', value: null },
            ],
            { opening: { quantity: '0', value: '0' }, priorMoveUnitCosts: new Map([['jan-out', '100']]) },
          ),
        ],
        '2026-02',
        method,
      );
      expect(febPartial.unpriced).toEqual([]);
      const fpItem = febPartial.items[0]!;
      const marPartial = closeMonth(
        [
          item(
            'A',
            [{ id: 'mp-void', date: '2026-03-05', quantity: '-5', value: null, sourceType: 'reversal', reversesMoveId: 'fp-ret' }],
            {
              opening: { quantity: fpItem.closingQuantity, value: fpItem.closingValue },
              ...(method === 'fifo' ? { openingLayers: fpItem.layers } : {}),
              priorMoveUnitCosts: new Map([['fp-ret', '100']]),
            },
          ),
        ],
        '2026-03',
        method,
      );
      expect(marPartial.unpriced).toEqual([]);
      expect(marPartial.negative).toEqual([]);
      expect(marPartial.items[0]?.closingQuantity).toBe('1');
      expect(Number(marPartial.items[0]?.closingValue)).toBeGreaterThanOrEqual(0);
    }

    // 8) Empty-stock FIFO issue immediately voided closes cleanly with zero unpriced items.
    const emptyFifoShortfallVoid = closeMonth(
      [
        item('A', [
          { id: 'm2-out-5', date: '2026-11-05', quantity: '-5', value: null },
          { id: 'm2-rev-5', date: '2026-11-05', quantity: '5', value: null, sourceType: 'reversal', reversesMoveId: 'm2-out-5' },
        ]),
      ],
      '2026-11',
      'fifo',
    );
    expect(emptyFifoShortfallVoid.unpriced).toEqual([]);
    expect(emptyFifoShortfallVoid.lines).toEqual([]);
  });

  it('posts exact cumulative cost via closeMonth for multi-step partial closed-period FIFO returns across VND, USD, and KWD (#11832)', () => {
    // 2-unit closed-period FIFO issue costing 100 + 101 = 201 VND (avg 100.5), returned 1 + 1 in Month 2.
    const sameMonthClose = closeMonth(
      [
        item(
          'A',
          [
            { id: 'm2-ret-1', date: '2026-11-05', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-out' },
            { id: 'm2-ret-2', date: '2026-11-10', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-out' },
          ],
          {
            opening: { quantity: '0', value: '0' },
            priorMoveUnitCosts: new Map([['m1-out', '100.5']]),
          },
        ),
      ],
      '2026-11',
      'fifo',
      'VND',
    );
    expect(sameMonthClose.unpriced).toEqual([]);
    expect(sameMonthClose.total).toBe('201');
    expect(sameMonthClose.lines).toEqual([
      { account: '156', debit: '201', credit: '0' },
      { account: '632', debit: '0', credit: '201' },
    ]);

    // Cross-month closed-period partial returns: Month 2 closed 1 unit @ 101 VND; Month 3 returns 1 unit -> posts exact 100 VND.
    const m3Close = closeMonth(
      [
        item(
          'A',
          [{ id: 'm3-ret-2', date: '2026-12-05', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-out' }],
          {
            opening: { quantity: '1', value: '101' },
            openingLayers: [{ sourceDate: '2026-11-05', sourceMoveId: 'm2-ret-1', remainingQuantity: '1', unitCost: '101', remainingValue: '101' }],
            priorMoveUnitCosts: new Map([['m1-out', '100.5']]),
            priorMoveReturns: new Map([['m1-out', { returnedQuantity: '1', returnedValue: '101' }]]),
          },
        ),
      ],
      '2026-12',
      'fifo',
      'VND',
    );
    expect(m3Close.unpriced).toEqual([]);
    expect(m3Close.total).toBe('100');
    expect(m3Close.lines).toEqual([
      { account: '156', debit: '100', credit: '0' },
      { account: '632', debit: '0', credit: '100' },
    ]);
    expect(m3Close.items[0]).toMatchObject({ closingQuantity: '2', closingValue: '201' });

    // 3-way partial returns with repeating fraction (100 / 3) across VND (0), USD (2), and KWD (3).
    const third = '33.333333333333333333';
    for (const currency of ['VND', 'USD', 'KWD'] as const) {
      const closed3Way = closeMonth(
        [
          item(
            'A',
            [
              { id: 'r1', date: '2026-11-01', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-3' },
              { id: 'r2', date: '2026-11-02', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-3' },
              { id: 'r3', date: '2026-11-03', quantity: '1', value: null, sourceType: 'manual_return', returnOfMoveId: 'm1-3' },
            ],
            {
              opening: { quantity: '0', value: '0' },
              priorMoveUnitCosts: new Map([['m1-3', third]]),
            },
          ),
        ],
        '2026-11',
        'fifo',
        currency,
      );
      expect(closed3Way.unpriced).toEqual([]);
      expect(closed3Way.total).toBe('100');
      expect(closed3Way.items[0]).toMatchObject({ outValue: '-100', closingValue: '100' });
    }
  });
});
