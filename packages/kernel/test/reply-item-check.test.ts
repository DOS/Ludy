// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import {
  checkReplyItemFigures,
  detectStockAvailabilityPromise,
  evaluateReplyItemGrounding,
  hasStockQuantityOrPriceCue,
  type VerifiedReplyItemSource,
} from '../src/reply-item-check.ts';

const COFFEE_ID = '00000000-0000-4000-8000-000000000101';
const TEA_ID = '00000000-0000-4000-8000-000000000102';

const COFFEE: VerifiedReplyItemSource = {
  id: COFFEE_ID,
  sku: 'CF-500',
  name: 'Cà phê Arabica 500g',
  unit: 'túi',
  onHand: '12.5',
  lastSoldPrice: '250000',
  currency: 'VND',
};

const TEA: VerifiedReplyItemSource = {
  id: TEA_ID,
  sku: 'TRA-XANH',
  name: 'Trà xanh hữu cơ',
  unit: 'hộp',
  onHand: '0',
  lastSoldPrice: null,
  currency: null,
};

describe('reply-item-check (#6821)', () => {
  it('detects Vietnamese and English stock-availability promises (with and without diacritics)', () => {
    expect(detectStockAvailabilityPromise('Dạ đảm bảo còn hàng cho anh nhé')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Dam bao con hang luon a')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Bên em chắc chắn còn 12 túi ạ')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Cam kết có hàng khi anh đặt')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Sản phẩm này luôn có sẵn tại shop')).not.toBeNull();
    expect(detectStockAvailabilityPromise('This item is guaranteed in stock for you.')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Definitely in stock right now!')).not.toBeNull();

    // Provisional stock phrasing must NOT trigger the promise flag.
    expect(detectStockAvailabilityPromise('Hiện tại trong kho đang còn 12.5 túi tại thời điểm kiểm tra ạ.')).toBeNull();
    expect(detectStockAvailabilityPromise('Dạ hiện tại còn hàng ạ, số lượng tồn kho có thể thay đổi trước khi chốt đơn.')).toBeNull();
  });

  it('verifies grounded prices and decimal stock quantities while ignoring embedded product specs, dates, times, phones, and ref codes', () => {
    const body =
      'Chào anh, Cà phê Arabica 500g (mã CF-500) hiện còn 12,5 túi tại thời điểm kiểm tra lúc 14:30 ngày 22/12/2026. ' +
      'Giá bán gần nhất là 250.000đ (250k). Đơn mẫu #1234, hotline 0901234567.';
    const res = checkReplyItemFigures(body, [COFFEE]);
    expect(res.status).toBe('verified');
    expect(res.unmatched).toEqual([]);
    expect(res.checkedCount).toBe(3); // 12,5 + 250.000đ + 250k
    expect(res.stockPromise).toBeNull();
  });

  it('flags mismatched price or stock figures with exact unmatched tokens', () => {
    const res = checkReplyItemFigures('Cà phê Arabica 500g hiện còn 20 túi, giá 199.000đ/túi ạ.', [COFFEE]);
    expect(res.status).toBe('mismatch');
    expect(res.unmatched).toEqual(['20', '199.000đ']);
  });

  it('flags invented price when item has null lastSoldPrice', () => {
    const res = checkReplyItemFigures('Trà xanh hữu cơ hiện còn 0 hộp, giá 120k ạ.', [TEA]);
    expect(res.status).toBe('mismatch');
    expect(res.unmatched).toEqual(['120k']);
  });

  it('matches Vietnamese million/thousand shorthand accurately with Decimal', () => {
    const bigItem: VerifiedReplyItemSource = {
      id: COFFEE_ID,
      sku: 'MAY-01',
      name: 'Máy pha cà phê',
      unit: 'cái',
      onHand: '3',
      lastSoldPrice: '1500000',
      currency: 'VND',
    };
    const res = checkReplyItemFigures('Máy pha cà phê còn 3 cái, giá 1,5 triệu (1.5tr / 1.500.000 VNĐ) ạ.', [bigItem]);
    expect(res.status).toBe('verified');
    expect(res.unmatched).toEqual([]);
    expect(res.checkedCount).toBe(4);
  });

  it('blocks when citedItemIds are provided but Finance is off or an item is missing', async () => {
    const financeOffQuery: QueryContext['query'] = async () => {
      throw new DomainError('MODULE_OFF', 403, 'Finance off');
    };
    const offRes = await evaluateReplyItemGrounding('Giá 250.000đ ạ', [COFFEE_ID], financeOffQuery);
    expect(offRes.checkStatus).toBe('missing_source');
    expect(offRes.blocked).toBe(true);

    const partialQuery: QueryContext['query'] = async (name) => {
      if (name === 'finance.stock_item.list') {
        return { status: 'ok', value: [{ id: COFFEE_ID, code: COFFEE.sku, name: COFFEE.name, unit: COFFEE.unit, onHand: COFFEE.onHand }] as never };
      }
      return { status: 'ok', value: { [COFFEE_ID]: { unitPrice: '250000', currency: 'VND' } } as never };
    };
    const missingRes = await evaluateReplyItemGrounding('Giá 250.000đ ạ', [COFFEE_ID, TEA_ID], partialQuery);
    expect(missingRes.checkStatus).toBe('missing_source');
    expect(missingRes.blocked).toBe(true);
  });

  it('runs defense-in-depth grounding when citedItemIds is omitted for stock cues or mentioned items, without false-flagging ordinary replies', async () => {
    const mockQuery: QueryContext['query'] = async (name) => {
      if (name === 'finance.stock_item.list') {
        return { status: 'ok', value: [{ id: COFFEE_ID, code: COFFEE.sku, name: COFFEE.name, unit: COFFEE.unit, onHand: COFFEE.onHand }] as never };
      }
      return { status: 'ok', value: { [COFFEE_ID]: { unitPrice: '250000', currency: 'VND' } } as never };
    };

    expect(hasStockQuantityOrPriceCue('Hiện còn 50 túi trong kho')).toBe(true);
    expect(hasStockQuantityOrPriceCue('Hẹn anh lúc 10:00 ngày 22/12 nhé')).toBe(false);

    // Omitted citedItemIds + fabricated stock count -> flagged and blocked.
    const ungrounded = await evaluateReplyItemGrounding('Cà phê Arabica 500g hiện còn 50 túi, giá 200k ạ', undefined, mockQuery);
    expect(ungrounded.checkStatus).toBe('mismatch');
    expect(ungrounded.unmatched).toEqual(['50', '200k']);
    expect(ungrounded.blocked).toBe(true);

    // Omitted citedItemIds + stock promise -> always blocked even with no numbers.
    const promised = await evaluateReplyItemGrounding('Bên em đảm bảo còn hàng cho anh nhé!', undefined, mockQuery);
    expect(promised.stockPromise).not.toBeNull();
    expect(promised.blocked).toBe(true);

    // Ordinary non-item reply with time/date/phone -> not applicable, not blocked.
    const ordinary = await evaluateReplyItemGrounding('Hẹn gặp anh lúc 14:30 ngày 25/12/2026, hotline 0901234567 ạ.', undefined, mockQuery);
    expect(ordinary.checkStatus).toBe('not_applicable');
    expect(ordinary.blocked).toBe(false);
  });
});
