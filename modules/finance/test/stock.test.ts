// SPDX-License-Identifier: AGPL-3.0-only
// The pure side of stock (#2512): how a name is reduced to its alias key, how a line's quantity becomes a move, and the figures a posting must never fail on.
import { describe, expect, it } from 'vitest';
import { STOCK_GOODS_ACCOUNT, isSaleOut, moveQuantity, movableQuantity, normalizeAlias, oppositeQuantity, plainQuantity, returnableQuantity, sameUnit } from '../src/domain/stock.ts';

describe('alias keys', () => {
  it('reduces two spellings of one name to one key: composed, lower case, one space, trimmed', () => {
    expect(normalizeAlias('  Phí   QUẢNG\tcáo  Facebook ')).toBe('phí quảng cáo facebook');
    // A decomposed accent is the composed one.
    expect(normalizeAlias('É')).toBe('é');
    expect(normalizeAlias('   ')).toBe('');
    expect(normalizeAlias('x'.repeat(400))).toHaveLength(300);
  });
  it('compares units without case or spacing', () => {
    expect(sameUnit('Gói', ' gói ')).toBe(true);
    expect(sameUnit('kg', 'gói')).toBe(false);
    expect(sameUnit(null, '')).toBe(true);
  });
});

describe('the factor of a name', () => {
  it('is any positive decimal with up to six places, trailing zeros included, and never zero', async () => {
    const { zStockFactor } = await import('@ludy/kernel-contract');
    for (const ok of ['1', '12', '0.5', '0.50', '0.250', '0.000001', '12.500000', '100000000000']) expect(zStockFactor.safeParse(ok).success, ok).toBe(true);
    for (const bad of ['0', '0.0', '0.000000', '-1', '1e3', '.5', '1.1234567', '', '01', 'abc']) expect(zStockFactor.safeParse(bad).success, bad).toBe(false);
  });
});

describe('what a line moves', () => {
  it('takes a positive decimal quantity and nothing else', () => {
    expect(movableQuantity('2')).toBe('2');
    expect(movableQuantity(' 2.50 ')).toBe('2.5');
    for (const none of [null, undefined, '', '0', '0.000', '-1', '1e3', 'abc', '1,5']) expect(movableQuantity(none), String(none)).toBeNull();
  });
  it('multiplies by the factor in decimals, signs a sale negative and rounds to six places', () => {
    expect(moveQuantity('purchase', '2', '10')).toBe('20');
    expect(moveQuantity('sale', '2', '10')).toBe('-20');
    expect(moveQuantity('purchase', '0.1', '3')).toBe('0.3');
    expect(moveQuantity('purchase', '1', '0.3333333')).toBe('0.333333');
  });
  it('leaves out a figure the stock cannot take, so a posting never fails on it', () => {
    expect(moveQuantity('purchase', '0.0000001', '1')).toBeNull();
    expect(moveQuantity('purchase', '99999999999999', '2')).toBeNull();
    expect(moveQuantity('purchase', '99999999999999', '1')).toBe('99999999999999');
  });
  it('writes a quantity as the API does and reverses one exactly', () => {
    expect(plainQuantity('5.500000')).toBe('5.5');
    expect(plainQuantity('-0.000000')).toBe('0');
    expect(oppositeQuantity('-20.5')).toBe('20.5');
    expect(oppositeQuantity('3')).toBe('-3');
    expect(oppositeQuantity('-5')).toBe('5');
    expect(oppositeQuantity('2.500000')).toBe('-2.5');
    expect(oppositeQuantity('12.345678')).toBe('-12.345678');
    expect(oppositeQuantity('-12.345678')).toBe('12.345678');
    expect(oppositeQuantity('0')).toBe('0');
    expect(oppositeQuantity('0.000000')).toBe('0');
    expect(oppositeQuantity('-0.000000')).toBe('0');
    expect(oppositeQuantity('-0')).toBe('0');
  });
  it('names the goods accounts of each side', () => {
    expect(STOCK_GOODS_ACCOUNT).toEqual({ purchase: '156', sale: '5111' });
  });
});

describe('a partial return of the goods of a sale (#3712)', () => {
  it('knows a sale stock-out: a document line or a CRM order line, below zero; nothing else', () => {
    expect(isSaleOut({ source: 'document_line', quantity: '-3' })).toBe(true);
    expect(isSaleOut({ source: 'crm_order_line', quantity: '-1.5' })).toBe(true);
    // A purchase line is a stock-in; a marketplace order line has its own return from the platform's report; a reversal, a count, a manual move and a return are not sales.
    expect(isSaleOut({ source: 'document_line', quantity: '3' })).toBe(false);
    for (const source of ['order_line', 'reversal', 'count', 'manual', 'sale_return']) expect(isSaleOut({ source, quantity: '-3' })).toBe(false);
  });

  it('works out what can still be returned: what was sold less the live returns, never below zero, to the six decimals', () => {
    expect(returnableQuantity('-10', '0')).toBe('10');
    expect(returnableQuantity('-10', '3')).toBe('7');
    expect(returnableQuantity('-10', '9.999999')).toBe('0.000001');
    expect(returnableQuantity('-10', '10')).toBe('0');
    expect(returnableQuantity('-10', '12')).toBe('0');
  });
});

describe('stock item list input contract (#8505)', () => {
  it('accepts optional search, limit and offset within bounds and rejects invalid values', async () => {
    const { STOCK_ITEM_LIST_LIMIT_MAX, STOCK_ITEM_LIST_OFFSET_MAX, STOCK_ITEM_LIST_SEARCH_MAX, zStockItemListInput } = await import('@ludy/kernel-contract');
    expect(zStockItemListInput.parse({})).toEqual({});
    expect(zStockItemListInput.parse({ search: '  SKU-01  ', limit: 51, offset: 50, includeInactive: true })).toEqual({
      search: 'SKU-01',
      limit: 51,
      offset: 50,
      includeInactive: true,
    });
    expect(zStockItemListInput.safeParse({ search: 'x'.repeat(STOCK_ITEM_LIST_SEARCH_MAX + 1) }).success).toBe(false);
    expect(zStockItemListInput.safeParse({ limit: 0 }).success).toBe(false);
    expect(zStockItemListInput.safeParse({ limit: STOCK_ITEM_LIST_LIMIT_MAX + 1 }).success).toBe(false);
    expect(zStockItemListInput.safeParse({ limit: 1.5 }).success).toBe(false);
    expect(zStockItemListInput.safeParse({ offset: -1 }).success).toBe(false);
    expect(zStockItemListInput.safeParse({ offset: STOCK_ITEM_LIST_OFFSET_MAX + 1 }).success).toBe(false);
    expect(zStockItemListInput.safeParse({ unknownField: true }).success).toBe(false);
  });
});
