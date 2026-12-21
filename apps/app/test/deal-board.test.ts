// SPDX-License-Identifier: AGPL-3.0-only
// The board's optimistic move (#2226): where a card sits once it is dropped, before the server answers.
import { describe, expect, it } from 'vitest';
import type { Board, Deal, PipelineStage } from '@ludy/kernel-contract';
import { dealFilterToAst } from '../src/lib/deal-filter.ts';
import { vietnamToday } from '@ludy/kernel-contract';
import {
  boardForecast,
  columnAverage,
  columnCalcValue,
  columnForecast,
  dealCloseDeltaDays,
  dealCurrencyScale,
  dealTopTabOf,
  isDealOverdue,
  isEmptyBoard,
  moveCard,
  normalizeDealView,
  parseDealAmountInput,
  readDealView,
  showAllClosed,
  sortBoardCards,
  withDealView,
} from '../src/lib/deal-board.ts';

const stage = (id: string, kind: PipelineStage['kind'], position: number): PipelineStage => ({ id, name: id, kind, position, winProbability: kind === 'won' ? 100 : 0 });
const deal = (id: string, stageId: string, stageKind: Deal['stageKind'] = 'open'): Deal => ({
  id,
  actorOrigin: 'ui',
  tainted: false,
  partyId: 'p',
  partyName: 'Công ty ABC',
  title: id,
  amount: '1000000.00',
  currency: 'VND',
  stageId,
  stageKind,
  expectedClose: null,
  ownerUserId: null,
  lostReason: null,
  closedAt: null,
  version: 1,
  canDelete: true,
  followUp: null,
  partyDuplicateOf: null,
  referredByPartyId: null,
  referredByPartyName: null,
  referredByOrigin: 'ui',
  referralWonAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
});
const board = (): Board => ({
  columns: [
    { stage: stage('new', 'open', 1), count: 3, total: '3000000.00', truncated: false, cards: [deal('a', 'new'), deal('b', 'new'), deal('c', 'new')] },
    { stage: stage('quote', 'open', 2), count: 1, total: '1000000.00', truncated: false, cards: [deal('d', 'quote')] },
    { stage: stage('won', 'won', 3), count: 0, total: '0', truncated: false, cards: [] },
  ],
});
const ids = (b: Board, stageId: string) => b.columns.find((c) => c.stage.id === stageId)!.cards.map((c) => c.id);

describe('moveCard', () => {
  it('puts a card before another one of its own column', () => {
    const b = board();
    expect(ids(moveCard(b, b.columns[0]!.cards[2]!, { stageId: 'new', beforeDealId: 'a' }), 'new')).toEqual(['c', 'a', 'b']);
  });

  it('puts a card at the end of its column when no card follows it', () => {
    const b = board();
    expect(ids(moveCard(b, b.columns[0]!.cards[0]!, { stageId: 'new', beforeDealId: null }), 'new')).toEqual(['b', 'c', 'a']);
  });

  it('moves a card to another column, before a card or at the end, and takes it out of the first', () => {
    const b = board();
    const before = moveCard(b, b.columns[0]!.cards[1]!, { stageId: 'quote', beforeDealId: 'd' });
    expect(ids(before, 'new')).toEqual(['a', 'c']);
    expect(ids(before, 'quote')).toEqual(['b', 'd']);
    const end = moveCard(b, b.columns[0]!.cards[1]!, { stageId: 'quote', beforeDealId: null });
    expect(ids(end, 'quote')).toEqual(['d', 'b']);
  });

  it('gives a card the stage and kind of its new column', () => {
    const b = board();
    const moved = moveCard(b, b.columns[0]!.cards[0]!, { stageId: 'won', beforeDealId: null });
    expect(moved.columns[2]!.cards[0]).toMatchObject({ id: 'a', stageId: 'won', stageKind: 'won' });
  });

  it('leaves counts and totals to the server, and the board alone for an unknown stage', () => {
    const b = board();
    const moved = moveCard(b, b.columns[0]!.cards[0]!, { stageId: 'quote', beforeDealId: null });
    expect(moved.columns.map((c) => [c.count, c.total])).toEqual([[3, '3000000.00'], [1, '1000000.00'], [0, '0']]);
    expect(moveCard(b, b.columns[0]!.cards[0]!, { stageId: 'gone', beforeDealId: null })).toBe(b);
  });

  it('preserves board currency and other-currency metadata on optimistic move (#11193)', () => {
    const usdBoard: Board = {
      ...board(),
      currency: 'USD',
      otherCurrencyCount: 2,
      otherCurrencies: ['EUR'],
    };
    const moved = moveCard(usdBoard, usdBoard.columns[0]!.cards[0]!, { stageId: 'quote', beforeDealId: null });
    expect(moved.currency).toBe('USD');
    expect(moved.otherCurrencyCount).toBe(2);
    expect(moved.otherCurrencies).toEqual(['EUR']);
  });
});

describe('"Xem tất cả" in a closed column (docs/plan/crm.md section 6)', () => {
  it('shows the deals of that status of every date and nothing else narrows them', () => {
    const won = showAllClosed('won');
    expect(won.status).toBe('won');
    expect(won).toMatchObject({ search: '', stage: '', owner: '', close: '', needsFollowUp: '', amountMin: '', amountMax: '', rest: [] });
    expect(dealFilterToAst(won).all).toEqual([{ field: 'status', op: 'is', value: 'won' }]);
    expect(dealFilterToAst(showAllClosed('lost')).all).toEqual([{ field: 'status', op: 'is', value: 'lost' }]);
  });

  it('gives a fresh state each time, so a later edit of the bar never changes the next one', () => {
    const a = showAllClosed('won');
    const b = showAllClosed('won');
    expect(a).not.toBe(b);
    expect(a.rest).not.toBe(b.rest);
  });
});

describe('the view in the address (#3647, #10328, #11029)', () => {
  it('reads the view `?tab=` names, aliases legacy reports to analytics, and returns undefined for unknown values', () => {
    expect(readDealView('?tab=next')).toBe('next');
    expect(readDealView('?x=1&tab=list')).toBe('list');
    expect(readDealView('?tab=analytics')).toBe('analytics');
    expect(readDealView('?tab=reports')).toBe('analytics');
    expect(normalizeDealView('reports')).toBe('analytics');
    expect(dealTopTabOf('board')).toBe('overview');
    expect(dealTopTabOf('list')).toBe('overview');
    expect(dealTopTabOf('next')).toBe('overview');
    expect(dealTopTabOf('analytics')).toBe('analytics');
    expect(readDealView('?tab=archived')).toBeUndefined();
    expect(readDealView('')).toBeUndefined();
  });

  it('sets the view and keeps the rest of the address', () => {
    expect(withDealView('', 'list')).toBe('?tab=list');
    expect(withDealView('', 'analytics')).toBe('?tab=analytics');
    expect(withDealView('?q=abc&tab=board', 'next')).toBe('?q=abc&tab=next');
  });
});

describe('dealCloseDeltaDays (#10328)', () => {
  it('computes signed whole-day deltas relative to Vietnam today', () => {
    expect(dealCloseDeltaDays('2026-11-23', '2026-11-18')).toBe(5);
    expect(dealCloseDeltaDays('2026-11-18', '2026-11-18')).toBe(0);
    expect(dealCloseDeltaDays('2026-11-15', '2026-11-18')).toBe(-3);
  });

  it('returns null for missing or malformed dates', () => {
    expect(dealCloseDeltaDays(null, '2026-11-18')).toBeNull();
    expect(dealCloseDeltaDays('', '2026-11-18')).toBeNull();
    expect(dealCloseDeltaDays('not-a-date', '2026-11-18')).toBeNull();
  });
});

describe('isEmptyBoard', () => {
  it('is true only when the board is answered and no column holds a deal', () => {
    expect(isEmptyBoard(undefined)).toBe(false);
    expect(isEmptyBoard({ columns: [] })).toBe(false);
    expect(isEmptyBoard({ columns: board().columns.map((c) => ({ ...c, count: 0, total: '0', cards: [] })) })).toBe(true);
    expect(isEmptyBoard(board())).toBe(false);
  });
});

describe('isDealOverdue (#3649)', () => {
  it('is by the calendar day in Vietnam: at 03:00 on 18 November there, a deal due on the 17th is overdue, though the UTC date is still the 17th', () => {
    const night = new Date('2026-11-17T20:00:00.000Z');
    expect(vietnamToday(night)).toBe('2026-11-18');
    expect(isDealOverdue({ stageKind: 'open', expectedClose: '2026-11-17' }, vietnamToday(night))).toBe(true);
    // Due today is not overdue yet.
    expect(isDealOverdue({ stageKind: 'open', expectedClose: '2026-11-18' }, vietnamToday(night))).toBe(false);
  });

  it('is never for a closed deal or one with no date', () => {
    expect(isDealOverdue({ stageKind: 'won', expectedClose: '2020-01-01' }, '2026-11-18')).toBe(false);
    expect(isDealOverdue({ stageKind: 'lost', expectedClose: '2020-01-01' }, '2026-11-18')).toBe(false);
    expect(isDealOverdue({ stageKind: 'open', expectedClose: null }, '2026-11-18')).toBe(false);
  });
});

describe('weighted forecast (#9551)', () => {
  const at = (kind: PipelineStage['kind'], winProbability: number): PipelineStage => ({ id: `${kind}-${winProbability}`, name: kind, kind, position: 1, winProbability });
  it('counts an open column at its stage probability, exactly, rounded to whole dong', () => {
    expect(columnForecast({ stage: at('open', 25), total: '3000000.00' })).toBe('750000');
    expect(columnForecast({ stage: at('open', 33), total: '100000.01' })).toBe('33000');
    expect(columnForecast({ stage: at('open', 50), total: '1.00' })).toBe('1');
    // Beyond what a JS number holds exactly.
    expect(columnForecast({ stage: at('open', 10), total: '123456789012345678.90' })).toBe('12345678901234568');
    expect(columnForecast({ stage: at('open', 0), total: '5000000' })).toBe('0');
  });
  it('forecasts nothing for Won and Lost and adds the open columns up', () => {
    expect(columnForecast({ stage: at('won', 100), total: '9000000' })).toBe('0');
    expect(columnForecast({ stage: at('lost', 0), total: '9000000' })).toBe('0');
    const b: Board = {
      columns: [
        { stage: at('open', 10), count: 2, total: '2000000', truncated: false, cards: [] },
        { stage: at('open', 75), count: 1, total: '4000000', truncated: false, cards: [] },
        { stage: at('won', 100), count: 1, total: '9000000', truncated: false, cards: [] },
      ],
    };
    expect(boardForecast(b)).toBe('3200000');
    expect(boardForecast({ columns: [] })).toBe('0');
  });
});

describe('column Calculate modes via decimal.js (#11028)', () => {
  const openStage = (winProbability: number): PipelineStage => ({
    id: `open-${winProbability}`,
    name: 'Open',
    kind: 'open',
    position: 1,
    winProbability,
  });

  it('computes columnAverage with decimal.js and safely returns 0 for empty columns (no division by zero)', () => {
    expect(columnAverage({ count: 0, total: '0' })).toBe('0');
    expect(columnAverage({ count: 0, total: '5000000' })).toBe('0');
    expect(columnAverage({ count: 3, total: '10000000.00' })).toBe('3333333');
    expect(columnAverage({ count: 2, total: '9007199254740994.00' })).toBe('4503599627370497');
  });

  it('computes total, weighted, count, and average via columnCalcValue', () => {
    const col = { stage: openStage(25), count: 4, total: '10000000.00' };
    expect(columnCalcValue(col, 'total')).toBe('10000000');
    expect(columnCalcValue(col, 'weighted')).toBe('2500000');
    expect(columnCalcValue(col, 'count')).toBe('4');
    expect(columnCalcValue(col, 'average')).toBe('2500000');

    const emptyCol = { stage: openStage(50), count: 0, total: '0' };
    expect(columnCalcValue(emptyCol, 'total')).toBe('0');
    expect(columnCalcValue(emptyCol, 'weighted')).toBe('0');
    expect(columnCalcValue(emptyCol, 'count')).toBe('0');
    expect(columnCalcValue(emptyCol, 'average')).toBe('0');
  });

  it('uses currency minor units for USD forecast/average, excludes otherCurrencyCount from average denominator, and normalizes decimal deal input (#11193)', () => {
    expect(dealCurrencyScale('VND')).toBe(0);
    expect(dealCurrencyScale('USD')).toBe(2);
    expect(dealCurrencyScale('JPY')).toBe(0);
    expect(dealCurrencyScale('KWD')).toBe(2);

    expect(columnForecast({ stage: openStage(33), total: '1000.00' }, 'USD')).toBe('330');
    expect(columnForecast({ stage: openStage(33), total: '101.00' }, 'USD')).toBe('33.33');

    const usdBoard: Board = {
      currency: 'USD',
      columns: [
        { stage: openStage(50), count: 2, total: '1000.50', otherCurrencyCount: 1, truncated: false, cards: [] },
        { stage: openStage(25), count: 1, total: '200.00', truncated: false, cards: [] },
      ],
    };
    expect(boardForecast(usdBoard)).toBe('550.25');

    // 3 total deals in column, 1 in EUR (excluded from total) -> divide by 2 USD deals only.
    expect(columnAverage({ count: 3, total: '1000.50', otherCurrencyCount: 1 }, 'USD')).toBe('500.25');
    // All deals in column are non-base currency -> base count is 0 -> return '0' safely.
    expect(columnAverage({ count: 2, total: '0', otherCurrencyCount: 2 }, 'USD')).toBe('0');
    expect(columnCalcValue({ stage: openStage(50), count: 3, total: '1000.50', otherCurrencyCount: 1 }, 'average', 'USD')).toBe('500.25');
    expect(columnCalcValue({ stage: openStage(50), count: 3, total: '1000.50', otherCurrencyCount: 1 }, 'weighted', 'USD')).toBe('500.25');

    expect(parseDealAmountInput('')).toBe('0');
    expect(parseDealAmountInput('1,250.50')).toBe('1250.50');
    expect(parseDealAmountInput('5.000.000')).toBe('5000000');
  });
});

describe('sortBoardCards (#11028)', () => {
  const make = (over: Partial<Deal> & { id: string }): Deal => ({
    ...deal(over.id, 'new'),
    ...over,
  });

  it('returns the original list untouched when sort is null', () => {
    const list = [make({ id: 'b', amount: '500' }), make({ id: 'a', amount: '100' })];
    expect(sortBoardCards(list, null)).toBe(list);
  });

  it('sorts by amount using Decimal comparison (never JS floats) with deterministic id tie-breaker', () => {
    const list = [
      make({ id: 'b', amount: '9007199254740992.00' }),
      make({ id: 'a', amount: '9007199254740993.00' }),
      make({ id: 'd', amount: '1000.50' }),
      make({ id: 'c', amount: '1000.50' }),
    ];
    expect(sortBoardCards(list, { field: 'amount', dir: 'desc' }).map((d) => d.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(sortBoardCards(list, { field: 'amount', dir: 'asc' }).map((d) => d.id)).toEqual(['c', 'd', 'b', 'a']);
  });

  it('sorts expected_close with NULLS LAST for both asc and desc', () => {
    const list = [
      make({ id: 'none-b', expectedClose: null }),
      make({ id: 'late', expectedClose: '2026-12-30' }),
      make({ id: 'early', expectedClose: '2026-12-05' }),
      make({ id: 'none-a', expectedClose: null }),
    ];
    expect(sortBoardCards(list, { field: 'expected_close', dir: 'asc' }).map((d) => d.id)).toEqual([
      'early',
      'late',
      'none-a',
      'none-b',
    ]);
    expect(sortBoardCards(list, { field: 'expected_close', dir: 'desc' }).map((d) => d.id)).toEqual([
      'late',
      'early',
      'none-a',
      'none-b',
    ]);
  });

  it('sorts by created, updated, and name', () => {
    const list = [
      make({ id: '1', title: 'B', createdAt: '2026-11-01T10:00:00.000Z', updatedAt: '2026-11-05T10:00:00.000Z' }),
      make({ id: '2', title: 'A', createdAt: '2026-11-03T10:00:00.000Z', updatedAt: '2026-11-02T10:00:00.000Z' }),
    ];
    expect(sortBoardCards(list, { field: 'created', dir: 'desc' }).map((d) => d.id)).toEqual(['2', '1']);
    expect(sortBoardCards(list, { field: 'updated', dir: 'asc' }).map((d) => d.id)).toEqual(['2', '1']);
    expect(sortBoardCards(list, { field: 'name', dir: 'asc' }).map((d) => d.id)).toEqual(['2', '1']);
  });
});
