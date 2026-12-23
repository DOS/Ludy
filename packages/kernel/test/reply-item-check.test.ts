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
  onHand: '4',
  lastSoldPrice: '180000',
  currency: 'VND',
};

const UNPRICED_TEA: VerifiedReplyItemSource = {
  ...TEA,
  onHand: '0',
  lastSoldPrice: null,
  currency: null,
};

describe('reply-item-check (#6821)', () => {
  it('detects affirmative Vietnamese and English stock-availability promises while allowing negated disclaimers', () => {
    expect(detectStockAvailabilityPromise('Dạ đảm bảo còn hàng cho anh nhé')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Trước hết đảm bảo còn hàng cho anh ạ')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Dạ đảm\u200B bảo còn hàng cho anh nhé')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Dạ vâng ạ\nĐảm bảo còn hàng nhé')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Dạ đảm bảo\ncòn hàng cho anh')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Em không giữ được giá cũ.\nĐảm bảo còn hàng cho anh!')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Anh không cần lo đảm bảo còn hàng nhé')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Dam bao con hang luon a')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Bên em chắc chắn còn 12 túi ạ')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Dạ đảm bảo còn 12.5 túi cho anh nhé')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Cam kết còn 12.5 túi khi anh đặt')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Dạ đảm bảo còn ạ')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Dạ đảm bảo có đủ hàng cho anh nhé')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Dạ đảm bảo với anh là còn hàng ạ')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Dạ đảm bảo bên em còn hàng ạ')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Dạ đảm bảo bên em vẫn còn ạ')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Đảm bảo bên em có hàng cho anh ạ')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Chắc chắn Cà phê Arabica 500g còn hàng ạ')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Còn hàng chắc chắn ạ')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Cà phê Arabica 500g còn hàng 100% ạ')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Cà phê Arabica 500g 100% còn hàng ạ')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Cà phê Arabica 500g còn 12.5 túi chắc chắn ạ')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Chắc chắn là còn hàng ạ')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Cam kết có hàng khi anh đặt')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Sản phẩm này luôn còn hàng tại shop')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Sản phẩm này luôn có hàng tại shop')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Sản phẩm này luôn sẵn hàng ạ')).not.toBeNull();
    expect(detectStockAvailabilityPromise('This item is guaranteed in stock for you.')).not.toBeNull();
    expect(detectStockAvailabilityPromise('We guarantee this coffee is in stock.')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Definitely in stock right now!')).not.toBeNull();

    // Negated caveats, non-stock phrasing, and provisional stock wording must NOT trigger the promise flag.
    expect(detectStockAvailabilityPromise('Em luôn còn nhớ lời anh dặn ạ.')).toBeNull();
    expect(detectStockAvailabilityPromise('Bên em luôn có sẵn nhân viên tư vấn ạ.')).toBeNull();
    expect(detectStockAvailabilityPromise('Bên em không đảm bảo còn hàng cho đến khi anh chốt đơn ạ.')).toBeNull();
    expect(detectStockAvailabilityPromise('Bên em không đảm bảo còn 12.5 túi khi anh đặt muộn ạ.')).toBeNull();
    expect(detectStockAvailabilityPromise('Hiện bên em chưa chắc chắn còn hàng vào ngày mai ạ.')).toBeNull();
    expect(detectStockAvailabilityPromise('Chắc chắn con bạn sẽ thích sản phẩm này ạ.')).toBeNull();
    expect(detectStockAvailabilityPromise('Cam kết có sản phẩm chính hãng 100% ạ.')).toBeNull();
    expect(detectStockAvailabilityPromise('Đảm bảo có 12 tháng bảo hành chính hãng ạ.')).toBeNull();
    expect(detectStockAvailabilityPromise('Áo 100% cotton, hiện còn hàng tại shop ạ.')).toBeNull();
    expect(detectStockAvailabilityPromise('We cannot guarantee availability until checkout.')).toBeNull();
    expect(detectStockAvailabilityPromise('Stock is not guaranteed in stock after today.')).toBeNull();
    expect(detectStockAvailabilityPromise('Hiện tại trong kho đang còn 12.5 túi tại thời điểm kiểm tra ạ.')).toBeNull();
  });

  it('verifies grounded prices, compound shorthands, and decimal stock while allowing delivery durations, dates, times, phones, and ref codes', () => {
    const body =
      'Chào anh, Cà phê Arabica 500g (mã CF-500) hiện còn 12,5 túi tại thời điểm kiểm tra lúc 14:30 ngày 22/12/2026. ' +
      'Giá bán gần nhất là 250.000đ (250k), giao trong 2-3 ngày. Đơn mẫu #1234, hotline 0901234567.';
    const res = checkReplyItemFigures(body, [COFFEE]);
    expect(res.status).toBe('verified');
    expect(res.unmatched).toEqual([]);
    expect(res.checkedCount).toBe(3); // 12,5 + 250.000đ + 250k (2-3 ngày is a delivery duration range)
    expect(res.stockPromise).toBeNull();
  });

  it('parses attached units (`50kg`, `50túi`), compound shorthand (`1tr5`), and full currency words (`199.000đồng`) and fails closed on mismatches', () => {
    const attached = checkReplyItemFigures('Hiện còn 50kg, 50túi, giá 1tr5 và 199.000đồng ạ.', [COFFEE]);
    expect(attached.status).toBe('mismatch');
    expect(attached.unmatched).toEqual(['50kg', '50túi', '1tr5', '199.000đồng']);

    const weirdSuffix = checkReplyItemFigures('Hiện còn 50xyz ạ.', [COFFEE]);
    expect(weirdSuffix.status).toBe('mismatch');
    expect(weirdSuffix.unmatched).toEqual(['50xyz']);

    const bigItem: VerifiedReplyItemSource = {
      id: COFFEE_ID,
      sku: 'MAY-01',
      name: 'Máy pha cà phê',
      unit: 'cái',
      onHand: '3',
      lastSoldPrice: '1500000',
      currency: 'VND',
    };
    const compoundOk = checkReplyItemFigures('Máy pha cà phê còn 3cái, giá 1tr5 (1,5 triệu / 1.500.000đồng) ạ.', [bigItem]);
    expect(compoundOk.status).toBe('verified');
    expect(compoundOk.checkedCount).toBe(4);
  });

  it('enforces figure type (stock vs price), currency match, and per-item attribution', () => {
    // Swapped stock and price on a single item: stock=12.5, price=250000 -> "còn 250000 túi, giá 12.5đ" MUST fail.
    const swappedType = checkReplyItemFigures('Cà phê Arabica 500g hiện còn 250000 túi, giá 12.5đ ạ.', [COFFEE]);
    expect(swappedType.status).toBe('mismatch');
    expect(swappedType.unmatched).toEqual(['250000', '12.5đ']);

    // `12.500` in Vietnamese means 12,500 and must NEVER match `onHand: '12.5'` (1000x overstatement).
    const thousandStock = checkReplyItemFigures('Hiện còn 12.500 túi ạ.', [COFFEE]);
    expect(thousandStock.status).toBe('mismatch');
    expect(thousandStock.unmatched).toEqual(['12.500']);

    // `250.000đ` must NOT match `onHand: '250'` as a decimal 250.
    const highStockItem: VerifiedReplyItemSource = { ...COFFEE, onHand: '250', lastSoldPrice: '100000' };
    const dotVnd = checkReplyItemFigures('Giá 250.000đ ạ.', [highStockItem]);
    expect(dotVnd.status).toBe('mismatch');
    expect(dotVnd.unmatched).toEqual(['250.000đ']);

    // Currency mismatch: `250.000 USD` must NOT match `250000 VND`.
    const wrongCurrency = checkReplyItemFigures('Giá 250.000 USD ạ.', [COFFEE]);
    expect(wrongCurrency.status).toBe('mismatch');
    expect(wrongCurrency.unmatched).toEqual(['250.000 USD']);

    // Two cited items with swapped prices MUST fail.
    const swappedItems = checkReplyItemFigures(
      'Cà phê Arabica 500g còn 12.5 túi, giá 180.000đ. Trà xanh hữu cơ còn 4 hộp, giá 250.000đ.',
      [COFFEE, TEA],
    );
    expect(swappedItems.status).toBe('mismatch');
    expect(swappedItems.unmatched).toEqual(['180.000đ', '250.000đ']);

    // Two cited items with correct per-item figures pass.
    const alignedItems = checkReplyItemFigures(
      'Cà phê Arabica 500g còn 12.5 túi, giá 250.000đ. Trà xanh hữu cơ còn 4 hộp, giá 180.000đ.',
      [COFFEE, TEA],
    );
    expect(alignedItems.status).toBe('verified');
    expect(alignedItems.checkedCount).toBe(4);
  });

  it('flags invented price when item has null lastSoldPrice', () => {
    const res = checkReplyItemFigures('Trà xanh hữu cơ hiện còn 0 hộp, giá 120k ạ.', [UNPRICED_TEA]);
    expect(res.status).toBe('mismatch');
    expect(res.unmatched).toEqual(['120k']);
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

  it('blocks uncited price/stock replies in orgs with active stock items without false-flagging ordinary replies', async () => {
    const mockQuery: QueryContext['query'] = async (name) => {
      if (name === 'finance.stock_item.list') {
        return { status: 'ok', value: [{ id: COFFEE_ID, code: COFFEE.sku, name: COFFEE.name, unit: COFFEE.unit, onHand: COFFEE.onHand }] as never };
      }
      return { status: 'ok', value: { [COFFEE_ID]: { unitPrice: '250000', currency: 'VND' } } as never };
    };

    expect(hasStockQuantityOrPriceCue('Hiện còn 50 túi trong kho')).toBe(true);
    expect(hasStockQuantityOrPriceCue('Dạ giá 199k ạ')).toBe(true);
    expect(hasStockQuantityOrPriceCue('Hẹn anh lúc 10:00 ngày 22/12 nhé')).toBe(false);

    // Omitted citedItemIds + fabricated price without item name -> fails closed as missing_source!
    const unattributedPrice = await evaluateReplyItemGrounding('Dạ giá 199k ạ', undefined, mockQuery);
    expect(unattributedPrice.checkStatus).toBe('missing_source');
    expect(unattributedPrice.blocked).toBe(true);

    // Omitted citedItemIds + mentioned item with wrong figures -> mismatch!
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

    // Shipping fee, quote total, and saved reply answers are NOT falsely blocked in orgs with active stock items.
    const shipping = await evaluateReplyItemGrounding('Phí ship nội thành 30k ạ.', undefined, mockQuery);
    expect(shipping.checkStatus).toBe('not_applicable');
    expect(shipping.blocked).toBe(false);

    const quoteTotal = await evaluateReplyItemGrounding('Em gửi báo giá tổng cộng 1.500.000đ ạ.', undefined, mockQuery);
    expect(quoteTotal.checkStatus).toBe('not_applicable');
    expect(quoteTotal.blocked).toBe(false);

    const savedReply = await evaluateReplyItemGrounding('Dạ giá combo đặc biệt là 199k ạ.', undefined, mockQuery, {
      savedReplyBody: 'Giá combo đặc biệt bên em là 199.000đ ạ.',
    });
    expect(savedReply.checkStatus).toBe('not_applicable');
    expect(savedReply.blocked).toBe(false);

    // Smuggling a fabricated price via an unrelated saved reply MUST still fail closed!
    const smuggledSavedReply = await evaluateReplyItemGrounding('Dạ giá bán là 999k ạ.', undefined, mockQuery, {
      savedReplyBody: 'Chào anh, shop cảm ơn anh đã nhắn tin ạ.',
    });
    expect(smuggledSavedReply.checkStatus).toBe('missing_source');
    expect(smuggledSavedReply.blocked).toBe(true);

    // Uncited bare price/unit (`199k/túi`) or stock count (`còn 50`) without item name fails closed, even after a shipping clause.
    const slashPrice = await evaluateReplyItemGrounding('Phí ship 30k ạ. Dạ 199k/túi ạ.', undefined, mockQuery);
    expect(slashPrice.checkStatus).toBe('missing_source');
    expect(slashPrice.blocked).toBe(true);
    const bareStock = await evaluateReplyItemGrounding('Dạ còn 50 ạ', undefined, mockQuery);
    expect(bareStock.checkStatus).toBe('missing_source');
    expect(bareStock.blocked).toBe(true);
  });

  it('catches numeric price/stock ranges, un-cited catalog items in cited drafts, diacritic-safe matching, shipping/saved-reply with item names, and avoids catalog queries on ordinary replies', async () => {
    // 1. Price/stock range preceded by `từ` must NOT be stripped as a short date.
    const priceRange = checkReplyItemFigures('Cà phê Arabica 500g giá từ 15-20 triệu ạ.', [COFFEE]);
    expect(priceRange.status).toBe('mismatch');
    const stockRange = checkReplyItemFigures('Cà phê Arabica 500g hiện còn từ 10-20 túi ạ.', [COFFEE]);
    expect(stockRange.status).toBe('mismatch');

    // 2. Cited `[COFFEE_ID]` while naming an UN-CITED catalog item (`Trà xanh hữu cơ`) fails closed as mismatch.
    let stockQueryCalls = 0;
    const multiCatalogQuery: QueryContext['query'] = async (name, input) => {
      if (name === 'finance.stock_item.list') {
        stockQueryCalls += 1;
        const ids = (input as { ids?: string[] } | undefined)?.ids;
        const all = [
          { id: COFFEE_ID, code: COFFEE.sku, name: COFFEE.name, unit: COFFEE.unit, onHand: COFFEE.onHand },
          { id: TEA_ID, code: TEA.sku, name: TEA.name, unit: TEA.unit, onHand: TEA.onHand },
          { id: '00000000-0000-4000-8000-000000000103', code: 'BAN-01', name: 'Bàn', unit: 'cái', onHand: '2' },
          { id: '00000000-0000-4000-8000-000000000104', code: 'COC-01', name: 'Cốc', unit: 'cái', onHand: '5' },
        ];
        return { status: 'ok', value: (ids ? all.filter((r) => ids.includes(r.id)) : all) as never };
      }
      return {
        status: 'ok',
        value: {
          [COFFEE_ID]: { unitPrice: '250000', currency: 'VND' },
          [TEA_ID]: { unitPrice: '180000', currency: 'VND' },
        } as never,
      };
    };

    const uncitedInCited = await evaluateReplyItemGrounding(
      'Trà xanh hữu cơ còn 12.5 hộp, giá 250.000đ ạ',
      [COFFEE_ID],
      multiCatalogQuery,
    );
    expect(uncitedInCited.checkStatus).toBe('mismatch');
    expect(uncitedInCited.unmatched).toContain('TRA-XANH');
    expect(uncitedInCited.blocked).toBe(true);

    // 3. Verified cited reply returns human-readable item labels (`SKU (name)`) and allows shipping fee & saved-reply figures.
    const verifiedWithShip = await evaluateReplyItemGrounding(
      'Cà phê Arabica 500g giá 250.000đ, phí ship 30k ạ.',
      [COFFEE_ID],
      multiCatalogQuery,
    );
    expect(verifiedWithShip.checkStatus).toBe('verified');
    expect(verifiedWithShip.verifiedItems).toEqual(['CF-500 (Cà phê Arabica 500g)']);
    expect(verifiedWithShip.blocked).toBe(false);

    const mentionedWithSaved = await evaluateReplyItemGrounding(
      'Cà phê Arabica 500g giá 260.000đ ạ.',
      undefined,
      multiCatalogQuery,
      { savedReplyBody: 'Ưu đãi Cà phê Arabica 500g giá 260.000đ ạ.' },
    );
    expect(mentionedWithSaved.checkStatus).toBe('not_applicable');
    expect(mentionedWithSaved.blocked).toBe(false);

    // 4. Diacritic-aware matching: "Bạn chuyển khoản cọc 200.000đ" must NOT match catalog items "Bàn" or "Cốc".
    const diacriticSafe = await evaluateReplyItemGrounding(
      'Bạn chuyển khoản cọc 200.000đ giúp shop nhé.',
      undefined,
      multiCatalogQuery,
    );
    expect(diacriticSafe.checkStatus).toBe('not_applicable');
    expect(diacriticSafe.blocked).toBe(false);

    // 5. Ordinary reply with only phone/time performs ZERO catalog DB queries.
    stockQueryCalls = 0;
    const phoneTimeOnly = await evaluateReplyItemGrounding(
      'Hẹn anh lúc 14:30 ngày 25/12/2026, hotline 0901234567 ạ.',
      undefined,
      multiCatalogQuery,
    );
    expect(phoneTimeOnly.checkStatus).toBe('not_applicable');
    expect(phoneTimeOnly.blocked).toBe(false);
    expect(stockQueryCalls).toBe(0);
  });

  it('closes all P1/P2 bypasses: bare "báo giá"/"cốc", saved-reply stock smuggling, comma-separated multi-item replies, overlapping prefix names, and thousands-grouped bare prices', async () => {
    const COFFEE_BASE_ID = '00000000-0000-4000-8000-000000000105';
    const CUP_ID = '00000000-0000-4000-8000-000000000106';
    const SHIRT_S_ID = '00000000-0000-4000-8000-000000000107';
    const SHIRT_L_ID = '00000000-0000-4000-8000-000000000108';
    const capturedPriceRequests: Array<Array<{ id: string; name: string; nameUnique?: boolean }>> = [];

    const fullCatalogQuery: QueryContext['query'] = async (name, input) => {
      if (name === 'finance.stock_item.list') {
        const { ids, offset = 0 } = (input as { ids?: string[]; offset?: number } | undefined) ?? {};
        const all = [
          { id: COFFEE_ID, code: COFFEE.sku, name: COFFEE.name, unit: COFFEE.unit, onHand: COFFEE.onHand },
          { id: COFFEE_BASE_ID, code: 'CF-BASE', name: 'Cà phê Arabica', unit: 'túi', onHand: '5' },
          { id: TEA_ID, code: TEA.sku, name: TEA.name, unit: TEA.unit, onHand: TEA.onHand },
          { id: CUP_ID, code: 'COC-01', name: 'Cốc', unit: 'cái', onHand: '0' },
          { id: SHIRT_S_ID, code: 'AO-S', name: 'Áo thun', unit: 'cái', onHand: '3' },
          { id: SHIRT_L_ID, code: 'AO-L', name: 'Áo thun', unit: 'cái', onHand: '7' },
        ];
        if (ids) return { status: 'ok', value: all.filter((r) => ids.includes(r.id)) as never };
        return { status: 'ok', value: all.slice(offset) as never };
      }
      const reqItems = (input as { items: Array<{ id: string; name: string; nameUnique?: boolean }> }).items;
      capturedPriceRequests.push(reqItems);
      return {
        status: 'ok',
        value: {
          [COFFEE_ID]: { unitPrice: '250000', currency: 'VND' },
          [COFFEE_BASE_ID]: { unitPrice: '200000', currency: 'VND' },
          [TEA_ID]: { unitPrice: '180000', currency: 'VND' },
          [CUP_ID]: { unitPrice: '50000', currency: 'VND' },
        } as never,
      };
    };

    // 1. "Em báo giá <item> <wrong price>" MUST fail closed in both cited and uncited paths (bare "báo giá" never exempts).
    const quotedCitedBad = await evaluateReplyItemGrounding(
      'Em báo giá Cà phê Arabica 500g là 199.000đ ạ',
      [COFFEE_ID],
      fullCatalogQuery,
    );
    expect(quotedCitedBad.checkStatus).toBe('mismatch');
    expect(quotedCitedBad.unmatched).toEqual(['199.000đ']);
    expect(quotedCitedBad.blocked).toBe(true);

    const quotedUncitedBad = await evaluateReplyItemGrounding(
      'Em báo giá Cà phê Arabica 500g là 199.000đ ạ',
      undefined,
      fullCatalogQuery,
    );
    expect(quotedUncitedBad.checkStatus).toBe('mismatch');
    expect(quotedUncitedBad.unmatched).toEqual(['199.000đ']);
    expect(quotedUncitedBad.blocked).toBe(true);

    // "Cốc giá 199k" MUST NOT be exempted as deposit ("cọc").
    const cupBad = await evaluateReplyItemGrounding('Cốc giá 199k ạ', [CUP_ID], fullCatalogQuery);
    expect(cupBad.checkStatus).toBe('mismatch');
    expect(cupBad.unmatched).toEqual(['199k']);
    expect(cupBad.blocked).toBe(true);

    // 2. Saved reply ("Giảm 10%") NEVER exempts a fabricated stock quantity ("Còn 10 cái" when onHand = 0).
    const savedStockSmuggle = await evaluateReplyItemGrounding(
      'Cốc hiện còn 10 cái ạ',
      [CUP_ID],
      fullCatalogQuery,
      { savedReplyBody: 'Ưu đãi tháng 12: Giảm 10% cho mọi đơn hàng.' },
    );
    expect(savedStockSmuggle.checkStatus).toBe('mismatch');
    expect(savedStockSmuggle.unmatched).toEqual(['10']);
    expect(savedStockSmuggle.blocked).toBe(true);

    // 3. Duplicate-name SKUs: citing ONLY one "Áo thun" SKU still passes `nameUnique: false` from catalog-wide count.
    capturedPriceRequests.length = 0;
    const singleShirt = await evaluateReplyItemGrounding('Mã AO-S hiện còn 3 cái ạ', [SHIRT_S_ID], fullCatalogQuery);
    expect(singleShirt.checkStatus).toBe('verified');
    expect(capturedPriceRequests[0]?.find((i) => i.id === SHIRT_S_ID)?.nameUnique).toBe(false);

    // 4. Comma-separated multi-item reply binds each figure to its nearest preceding item, and rejects swapped prices.
    const commaOk = checkReplyItemFigures(
      'Cà phê Arabica 500g giá 250.000đ, Trà xanh hữu cơ giá 180.000đ ạ.',
      [COFFEE, TEA],
    );
    expect(commaOk.status).toBe('verified');
    expect(commaOk.checkedCount).toBe(2);

    const commaSwapped = checkReplyItemFigures(
      'Cà phê Arabica 500g giá 180.000đ, Trà xanh hữu cơ giá 250.000đ ạ.',
      [COFFEE, TEA],
    );
    expect(commaSwapped.status).toBe('mismatch');
    expect(commaSwapped.unmatched).toEqual(['180.000đ', '250.000đ']);

    // Shared conjunction mention still requires every mentioned item to match.
    const sharedMismatch = checkReplyItemFigures(
      'Cà phê Arabica 500g và Trà xanh hữu cơ đều giá 250.000đ ạ.',
      [COFFEE, TEA],
    );
    expect(sharedMismatch.status).toBe('mismatch');
    expect(sharedMismatch.unmatched).toEqual(['250.000đ']);

    // 5. Overlapping prefix names: citing "Cà phê Arabica 500g" is NOT blocked by shorter catalog item "Cà phê Arabica".
    const prefixOk = await evaluateReplyItemGrounding(
      'Cà phê Arabica 500g hiện còn 12.5 túi, giá 250.000đ ạ',
      [COFFEE_ID],
      fullCatalogQuery,
    );
    expect(prefixOk.checkStatus).toBe('verified');
    expect(prefixOk.blocked).toBe(false);

    // 6. Uncited thousands-grouped bare price ("Dạ 199.000 một túi ạ"), ungrouped >=1000 bare price ("Dạ 199000 một túi ạ"),
    // and VND `₫` symbol ("Dạ 199000₫/túi ạ") all fail closed as missing_source.
    const bareThousands = await evaluateReplyItemGrounding('Dạ 199.000 một túi ạ', undefined, fullCatalogQuery);
    expect(bareThousands.checkStatus).toBe('missing_source');
    expect(bareThousands.blocked).toBe(true);

    const bareUngrouped = await evaluateReplyItemGrounding('Dạ 199000 một túi ạ', undefined, fullCatalogQuery);
    expect(bareUngrouped.checkStatus).toBe('missing_source');
    expect(bareUngrouped.blocked).toBe(true);

    const dongSign = await evaluateReplyItemGrounding('Dạ 199000₫/túi ạ', undefined, fullCatalogQuery);
    expect(dongSign.checkStatus).toBe('missing_source');
    expect(dongSign.blocked).toBe(true);

    // 7. Saved reply about Arabica MUST NOT exempt a wrong price on Robusta (item-level saved-reply binding).
    const ROBUSTA_ID = '00000000-0000-4000-8000-000000000109';
    const arabicaRobustaQuery: QueryContext['query'] = async (name, input) => {
      if (name === 'finance.stock_item.list') {
        const ids = (input as { ids?: string[] } | undefined)?.ids;
        const all = [
          { id: COFFEE_ID, code: COFFEE.sku, name: COFFEE.name, unit: COFFEE.unit, onHand: COFFEE.onHand },
          { id: ROBUSTA_ID, code: 'CF-ROB', name: 'Cà phê Robusta', unit: 'túi', onHand: '8' },
        ];
        return { status: 'ok', value: (ids ? all.filter((r) => ids.includes(r.id)) : all) as never };
      }
      return {
        status: 'ok',
        value: {
          [COFFEE_ID]: { unitPrice: '250000', currency: 'VND' },
          [ROBUSTA_ID]: { unitPrice: '180000', currency: 'VND' },
        } as never,
      };
    };
    const crossProductSaved = await evaluateReplyItemGrounding(
      'Cà phê Robusta giá 250.000đ ạ',
      [ROBUSTA_ID],
      arabicaRobustaQuery,
      { savedReplyBody: 'Cà phê Arabica 500g giá 250.000đ ạ.' },
    );
    expect(crossProductSaved.checkStatus).toBe('mismatch');
    expect(crossProductSaved.unmatched).toEqual(['250.000đ']);
    expect(crossProductSaved.blocked).toBe(true);

    // 8. Fee/total context ONLY exempts the first non-item figure (never later item prices or `x unitPrice` or `/unit`).
    const shipPlusItemPrice = await evaluateReplyItemGrounding(
      'Cà phê Arabica 500g phí ship 30k và 199k/túi ạ',
      [COFFEE_ID],
      fullCatalogQuery,
    );
    expect(shipPlusItemPrice.checkStatus).toBe('mismatch');
    expect(shipPlusItemPrice.unmatched).toEqual(['199k']);
    expect(shipPlusItemPrice.blocked).toBe(true);

    const totalMultiplyPrice = await evaluateReplyItemGrounding(
      'Tổng cộng 3 túi x 199k ạ',
      undefined,
      fullCatalogQuery,
    );
    expect(totalMultiplyPrice.checkStatus).toBe('missing_source');
    expect(totalMultiplyPrice.blocked).toBe(true);

    // 9. Glued cue-figures (`giá199k`, `còn50 túi`), unaccented verified replies, and quantities before item names.
    const glued = checkReplyItemFigures('Cà phê Arabica 500g giá199k còn50 túi ạ.', [COFFEE]);
    expect(glued.status).toBe('mismatch');
    expect(glued.unmatched).toEqual(['giá199k', 'còn50']);

    const unaccentedOk = checkReplyItemFigures('Ca phe Arabica 500g gia 250k a', [COFFEE]);
    expect(unaccentedOk.status).toBe('verified');
    expect(unaccentedOk.checkedCount).toBe(1);

    const qtyBeforeItemOk = checkReplyItemFigures(
      '12.5 túi Cà phê Arabica 500g và 4 hộp Trà xanh hữu cơ ạ.',
      [COFFEE, TEA],
    );
    expect(qtyBeforeItemOk.status).toBe('verified');
    expect(qtyBeforeItemOk.checkedCount).toBe(2);

    // 10. Included/free shipping phrases NEVER exempt a fabricated item price (both cited and uncited).
    for (const badBody of [
      'Cà phê Arabica 500g giá đã bao gồm phí ship là 199k ạ',
      'Cà phê Arabica 500g free shipping giá chỉ 199k ạ',
    ]) {
      const citedRes = await evaluateReplyItemGrounding(badBody, [COFFEE_ID], fullCatalogQuery);
      expect(citedRes.checkStatus, `cited: ${badBody}`).toBe('mismatch');
      expect(citedRes.unmatched, `cited: ${badBody}`).toEqual(['199k']);
      expect(citedRes.blocked, `cited: ${badBody}`).toBe(true);

      const uncitedRes = await evaluateReplyItemGrounding(badBody, undefined, fullCatalogQuery);
      expect(uncitedRes.checkStatus, `uncited: ${badBody}`).toBe('mismatch');
      expect(uncitedRes.unmatched, `uncited: ${badBody}`).toEqual(['199k']);
      expect(uncitedRes.blocked, `uncited: ${badBody}`).toBe(true);
    }

    // 11. Qualitative in-stock claim against zero on-hand stock fails closed, positive on-hand passes,
    // spelled-out amounts fail closed, and zero-figure cited replies return `no_figures` (never `verified`).
    const zeroStockInStock = await evaluateReplyItemGrounding('Cốc hiện còn hàng ạ', [CUP_ID], fullCatalogQuery);
    expect(zeroStockInStock.checkStatus).toBe('mismatch');
    expect(zeroStockInStock.blocked).toBe(true);

    const zeroStockUncited = await evaluateReplyItemGrounding('Cốc hiện còn hàng ạ', undefined, fullCatalogQuery);
    expect(zeroStockUncited.checkStatus).toBe('mismatch');
    expect(zeroStockUncited.blocked).toBe(true);

    const positiveInStock = await evaluateReplyItemGrounding('Cà phê Arabica 500g hiện còn hàng ạ', [COFFEE_ID], fullCatalogQuery);
    expect(positiveInStock.checkStatus).toBe('verified');
    expect(positiveInStock.blocked).toBe(false);

    const spelledPrice = await evaluateReplyItemGrounding('Cà phê Arabica 500g giá hai trăm nghìn ạ', [COFFEE_ID], fullCatalogQuery);
    expect(spelledPrice.checkStatus).toBe('mismatch');
    expect(spelledPrice.blocked).toBe(true);

    const spelledStock = await evaluateReplyItemGrounding('Cốc hiện còn năm cái ạ', [CUP_ID], fullCatalogQuery);
    expect(spelledStock.checkStatus).toBe('mismatch');
    expect(spelledStock.blocked).toBe(true);

    const noFiguresCited = await evaluateReplyItemGrounding(
      'Cà phê Arabica 500g là hạt rang mộc từ Đà Lạt ạ',
      [COFFEE_ID],
      fullCatalogQuery,
    );
    expect(noFiguresCited.checkStatus).toBe('no_figures');
    expect(noFiguresCited.blocked).toBe(false);

    // 12. Mixed-accent multi-word uncited item (`Tra xanh huu co giá 250.000đ` with only Coffee cited) fails closed,
    // and per-unit wording (`giá 250.000đ/1 túi`) verifies cleanly.
    const mixedAccentUncited = await evaluateReplyItemGrounding(
      'Tra xanh huu co giá 250.000đ ạ',
      [COFFEE_ID],
      fullCatalogQuery,
    );
    expect(mixedAccentUncited.checkStatus).toBe('mismatch');
    expect(mixedAccentUncited.unmatched).toContain('TRA-XANH');
    expect(mixedAccentUncited.blocked).toBe(true);

    const perUnitOne = checkReplyItemFigures('Cà phê Arabica 500g giá 250.000đ/1 túi ạ.', [COFFEE]);
    expect(perUnitOne.status).toBe('verified');
    expect(perUnitOne.checkedCount).toBe(1);

    // 13. Unit mismatch on stock and price ("còn 12.5 thùng, giá 250.000đ/thùng" for an item sold by `túi`) MUST fail.
    const wrongUnitBoth = checkReplyItemFigures('Cà phê Arabica 500g còn 12.5 thùng, giá 250.000đ/thùng ạ.', [COFFEE]);
    expect(wrongUnitBoth.status).toBe('mismatch');
    expect(wrongUnitBoth.unmatched).toEqual(['12.5', '250.000đ']);

    const wrongUnitPerOne = checkReplyItemFigures('Cà phê Arabica 500g giá 250.000đ/1 thùng ạ.', [COFFEE]);
    expect(wrongUnitPerOne.status).toBe('mismatch');
    expect(wrongUnitPerOne.unmatched).toEqual(['250.000đ']);

    // 14. Multi-word Vietnamese spelled-out numbers (`mươi`, `mười lăm`, `mười hai`) fail closed cited & uncited.
    for (const phrase of [
      'Cà phê Arabica 500g giá hai mươi nghìn ạ',
      'Cà phê Arabica 500g giá năm mươi nghìn ạ',
      'Cà phê Arabica 500g giá mười lăm nghìn ạ',
      'Cà phê Arabica 500g còn hai mươi túi ạ',
      'Cốc hiện còn mười hai cái ạ',
    ]) {
      const cId = phrase.includes('Cốc') ? CUP_ID : COFFEE_ID;
      const cRes = await evaluateReplyItemGrounding(phrase, [cId], fullCatalogQuery);
      expect(cRes.checkStatus, `cited: ${phrase}`).toBe('mismatch');
      expect(cRes.blocked, `cited: ${phrase}`).toBe(true);

      const uRes = await evaluateReplyItemGrounding(phrase, undefined, fullCatalogQuery);
      expect(uRes.checkStatus, `uncited: ${phrase}`).toBe('mismatch');
      expect(uRes.blocked, `uncited: ${phrase}`).toBe(true);
    }

    // 15. Closing question after a comma NEVER suppresses an earlier in-stock claim, and bare "vẫn còn ạ" / "còn nhiều ạ"
    // at zero stock fails closed.
    const commaQuestionZeroStock = await evaluateReplyItemGrounding(
      'Cốc hiện còn hàng ạ, anh lấy mấy cái?',
      [CUP_ID],
      fullCatalogQuery,
    );
    expect(commaQuestionZeroStock.checkStatus).toBe('mismatch');
    expect(commaQuestionZeroStock.blocked).toBe(true);

    for (const bareZero of ['Cốc vẫn còn ạ', 'Cốc còn nhiều ạ']) {
      const res = await evaluateReplyItemGrounding(bareZero, [CUP_ID], fullCatalogQuery);
      expect(res.checkStatus, bareZero).toBe('mismatch');
      expect(res.blocked, bareZero).toBe(true);
    }

    // 16. Trailing currency after multiplier (`giá 250k USD`) fails against VND, and numeric barcode SKUs (`mã 8934567`) pass.
    const trailingUsd = checkReplyItemFigures('Cà phê Arabica 500g giá 250k USD ạ.', [COFFEE]);
    expect(trailingUsd.status).toBe('mismatch');
    expect(trailingUsd.unmatched).toEqual(['250k']);

    const barcodeItem: VerifiedReplyItemSource = { ...COFFEE, sku: '8934567' };
    const barcodeOk = checkReplyItemFigures('Mã 8934567 hiện còn 12.5 túi, giá 250.000đ ạ.', [barcodeItem]);
    expect(barcodeOk.status).toBe('verified');
    expect(barcodeOk.checkedCount).toBe(2);

    // 17. Forward binding for `in_stock_claim` and `price` before item name (catches zero-stock Cốc and swapped Tea price).
    const cupZeroSource: VerifiedReplyItemSource = { id: CUP_ID, sku: 'COC-01', name: 'Cốc', unit: 'cái', onHand: '0', lastSoldPrice: '50000', currency: 'VND' };
    const forwardInStockZero = checkReplyItemFigures(
      'Cà phê Arabica 500g giá 250.000đ, bên em cũng có sẵn Cốc ạ.',
      [COFFEE, cupZeroSource],
    );
    expect(forwardInStockZero.status).toBe('mismatch');
    expect(forwardInStockZero.unmatched).toContain('có sẵn');

    const forwardSwappedPrice = checkReplyItemFigures(
      'Cà phê Arabica 500g giá 250.000đ, giá 250.000đ cho Trà xanh hữu cơ ạ.',
      [COFFEE, TEA],
    );
    expect(forwardSwappedPrice.status).toBe('mismatch');
    expect(forwardSwappedPrice.unmatched).toEqual(['250.000đ']);

    // 18. Ordinary non-item replies (business hours, `14h30`, `5km`, `1900 1234` hotline, bank account, order confirmations)
    // are NOT blocked in orgs with active stock items.
    for (const ordinaryMsg of [
      'Dạ shop mở cửa từ 8h đến 21h ạ.',
      'Hẹn anh 14h30 nhé.',
      'Shop cách trung tâm 5km ạ.',
      'Anh gọi hotline 1900 1234 giúp shop ạ.',
      'Anh chuyển khoản vào STK 0123456789 giúp em ạ.',
      'Shop đã nhận đơn 2 hộp của anh ạ.',
    ]) {
      const res = await evaluateReplyItemGrounding(ordinaryMsg, undefined, fullCatalogQuery);
      expect(res.checkStatus, ordinaryMsg).toBe('not_applicable');
      expect(res.blocked, ordinaryMsg).toBe(false);
    }

    const orderConfirmCited = checkReplyItemFigures('Anh đặt 2 túi Cà phê Arabica 500g, giá 250.000đ/túi ạ.', [COFFEE]);
    expect(orderConfirmCited.status).toBe('verified');
    expect(orderConfirmCited.checkedCount).toBe(1);

    // 19. Trailing number modifiers (`1 triệu rưỡi`, `1 triệu hai trăm nghìn`, `1 triệu 5`, `2 chục túi`),
    // uncued spelled-out money/stock ("Giá <item> là hai trăm nghìn", "chỉ hai trăm nghìn một túi", "Cốc hiện còn hai mươi ạ"),
    // "có hàng" at zero stock, "giá Zalo 199.000 đồng", and total + per-unit forms all fail closed.
    const millionItem: VerifiedReplyItemSource = { ...COFFEE, onHand: '2', lastSoldPrice: '1000000' };
    for (const modPhrase of [
      'Cà phê Arabica 500g giá 1 triệu rưỡi ạ.',
      'Cà phê Arabica 500g giá 1 triệu hai trăm nghìn ạ.',
      'Cà phê Arabica 500g giá 1 triệu 5 ạ.',
      'Cà phê Arabica 500g còn 2 chục túi ạ.',
    ]) {
      const res = checkReplyItemFigures(modPhrase, [millionItem]);
      expect(res.status, modPhrase).toBe('mismatch');
    }

    for (const [phrase, cid] of [
      ['Giá Cà phê Arabica 500g là hai trăm nghìn ạ', COFFEE_ID],
      ['Cà phê Arabica 500g chỉ hai trăm nghìn một túi ạ', COFFEE_ID],
      ['Cốc hiện còn hai mươi ạ', CUP_ID],
      ['Cốc hiện đang có hàng ạ', CUP_ID],
      ['Cà phê Arabica 500g giá Zalo 199.000 đồng ạ', COFFEE_ID],
      ['Cà phê Arabica 500g tổng cộng 199k/1 túi ạ', COFFEE_ID],
      ['Cà phê Arabica 500g tổng cộng 199.000đ một túi ạ', COFFEE_ID],
      ['Cà phê Arabica 500g tổng cộng 199.000 đ/túi ạ', COFFEE_ID],
    ] as const) {
      const res = await evaluateReplyItemGrounding(phrase, [cid], fullCatalogQuery);
      expect(res.checkStatus, phrase).toBe('mismatch');
      expect(res.blocked, phrase).toBe(true);
    }

    // 20. Bare thousands-grouped price ("Dạ 199.000 ạ") fails closed cited & uncited; spaced `đ` ("Cốc chỉ 250,000 đ")
    // never verifies against stock; unpunctuated trailing question never suppresses zero-stock claim; durations after
    // "còn" ("Chương trình còn 3 ngày ạ") and non-cue percentages ("100% nguyên chất") do NOT falsely block.
    const bareGroupedUncited = await evaluateReplyItemGrounding('Dạ 199.000 ạ', undefined, fullCatalogQuery);
    expect(bareGroupedUncited.checkStatus).toBe('missing_source');
    expect(bareGroupedUncited.blocked).toBe(true);

    const bareGroupedCited = await evaluateReplyItemGrounding('Dạ 199.000 ạ', [COFFEE_ID], fullCatalogQuery);
    expect(bareGroupedCited.checkStatus).toBe('mismatch');
    expect(bareGroupedCited.blocked).toBe(true);

    const highStockCup: VerifiedReplyItemSource = { id: CUP_ID, sku: 'COC-01', name: 'Cốc', unit: 'cái', onHand: '250', lastSoldPrice: '50000', currency: 'VND' };
    const spacedDongPrice = checkReplyItemFigures('Cốc chỉ 250,000 đ ạ.', [highStockCup]);
    expect(spacedDongPrice.status).toBe('mismatch');

    const unpunctuatedQuestionZero = await evaluateReplyItemGrounding(
      'Cốc vẫn còn hàng ạ anh lấy mấy cái?',
      [CUP_ID],
      fullCatalogQuery,
    );
    expect(unpunctuatedQuestionZero.checkStatus).toBe('mismatch');
    expect(unpunctuatedQuestionZero.blocked).toBe(true);

    const promoDuration = await evaluateReplyItemGrounding('Chương trình còn 3 ngày ạ.', undefined, fullCatalogQuery);
    expect(promoDuration.checkStatus).toBe('not_applicable');
    expect(promoDuration.blocked).toBe(false);

    const citedPercentOk = checkReplyItemFigures('Cà phê Arabica 500g 100% nguyên chất, giá 250.000đ ạ.', [COFFEE]);
    expect(citedPercentOk.status).toBe('verified');
    expect(citedPercentOk.checkedCount).toBe(1);

    // 21. Comma-grouped thousands (`5,000 túi`, `12,500 túi`, `$5,000`) NEVER match 1000x smaller values;
    // uncited bare `Dạ 199000 ạ` and item-clause total `Cà phê Arabica 500g tổng cộng 199k ạ` both fail closed.
    const fiveStock: VerifiedReplyItemSource = { ...COFFEE, onHand: '5', lastSoldPrice: '5', currency: 'USD' };
    expect(checkReplyItemFigures('Cà phê Arabica 500g còn 5,000 túi ạ.', [fiveStock]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Cà phê Arabica 500g còn 12,500 túi ạ.', [COFFEE]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Cà phê Arabica 500g giá $5,000 ạ.', [fiveStock]).status).toBe('mismatch');

    const bareUngroupedNoUnit = await evaluateReplyItemGrounding('Dạ 199000 ạ', undefined, fullCatalogQuery);
    expect(bareUngroupedNoUnit.checkStatus).toBe('missing_source');
    expect(bareUngroupedNoUnit.blocked).toBe(true);

    const itemWithTotalBad = await evaluateReplyItemGrounding(
      'Cà phê Arabica 500g tổng cộng 199k ạ',
      [COFFEE_ID],
      fullCatalogQuery,
    );
    expect(itemWithTotalBad.checkStatus).toBe('mismatch');
    expect(itemWithTotalBad.blocked).toBe(true);

    // 22. Unknown and trade units (`kiện`, `lốc`, `két`, `vỉ`, `tạ`, `tấn`, `pallet`) fail closed on both price and stock;
    // prices 18000000 / 19000000 are NEVER masked as hotlines; single-word unitless spelled stock ("Cốc còn mười ạ")
    // and unsupported discount percentages ("giảm 50%") fail closed.
    const kgItem: VerifiedReplyItemSource = { ...COFFEE, unit: 'kg' };
    for (const badUnitMsg of [
      'Cà phê Arabica 500g giá 250.000đ/kiện ạ.',
      'Cà phê Arabica 500g giá 250.000đ một lốc ạ.',
      'Cà phê Arabica 500g giá 250.000đ/pallet ạ.',
      'Cà phê Arabica 500g còn 12.5 két ạ.',
      'Cà phê Arabica 500g còn 12.5 vỉ ạ.',
      'Cà phê Arabica 500g còn 12.5 tạ ạ.',
    ]) {
      expect(checkReplyItemFigures(badUnitMsg, [COFFEE]).status, badUnitMsg).toBe('mismatch');
    }
    expect(checkReplyItemFigures('Cà phê Arabica 500g còn 12.5 tấn ạ.', [kgItem]).status).toBe('mismatch');

    for (const hotlineRangePrice of [
      'Cà phê Arabica 500g giá 18000000 ạ.',
      'Cà phê Arabica 500g giá 19000000 ạ.',
    ]) {
      const res = await evaluateReplyItemGrounding(hotlineRangePrice, [COFFEE_ID], fullCatalogQuery);
      expect(res.checkStatus, hotlineRangePrice).toBe('mismatch');
      expect(res.blocked, hotlineRangePrice).toBe(true);
    }

    const singleSpelledStock = await evaluateReplyItemGrounding('Cốc còn mười ạ', [CUP_ID], fullCatalogQuery);
    expect(singleSpelledStock.checkStatus).toBe('mismatch');
    expect(singleSpelledStock.blocked).toBe(true);

    const discountPercentBad = checkReplyItemFigures('Cà phê Arabica 500g giá 250.000đ, giảm 50% ạ.', [COFFEE]);
    expect(discountPercentBad.status).toBe('mismatch');
    expect(discountPercentBad.unmatched).toEqual(['50%']);

    // 23. Compound money suffixes (`199kđ`, `199kvnd`, `199trđ`) fail closed cited & uncited;
    // multi-unit order totals require `qty * lastSoldPrice`; saved-reply exemption enforces unit match;
    // seller fulfillment claims ("bên em giao 500 cái") are verified against stock.
    for (const badCompound of [
      'Cà phê Arabica 500g giá chỉ 199kđ ạ.',
      'Cà phê Arabica 500g giá chỉ 199kvnd ạ.',
      'Cà phê Arabica 500g giá chỉ 199trđ ạ.',
    ]) {
      const cRes = await evaluateReplyItemGrounding(badCompound, [COFFEE_ID], fullCatalogQuery);
      expect(cRes.checkStatus, `cited: ${badCompound}`).toBe('mismatch');
      expect(cRes.blocked, `cited: ${badCompound}`).toBe(true);
      const uRes = await evaluateReplyItemGrounding(badCompound, undefined, fullCatalogQuery);
      expect(uRes.checkStatus, `uncited: ${badCompound}`).toBe('mismatch');
      expect(uRes.blocked, `uncited: ${badCompound}`).toBe(true);
    }

    const halfPriceMultiUnit = checkReplyItemFigures('Anh mua 2 túi Cà phê Arabica 500g chỉ 250.000đ ạ.', [COFFEE]);
    expect(halfPriceMultiUnit.status).toBe('mismatch');
    const correctMultiUnit = checkReplyItemFigures('Anh mua 2 túi Cà phê Arabica 500g chỉ 500.000đ ạ.', [COFFEE]);
    expect(correctMultiUnit.status).toBe('verified');
    expect(correctMultiUnit.checkedCount).toBe(1);

    const savedUnitMismatch = await evaluateReplyItemGrounding(
      'Cà phê Arabica 500g giá 25.000đ/thùng ạ.',
      [COFFEE_ID],
      fullCatalogQuery,
      { savedReplyBody: 'Cà phê Arabica 500g giá 25.000đ/gói ạ.' },
    );
    expect(savedUnitMismatch.checkStatus).toBe('mismatch');
    expect(savedUnitMismatch.blocked).toBe(true);

    const sellerDeliveryZeroStock = await evaluateReplyItemGrounding(
      'Cốc bên em giao 500 cái ngay hôm nay ạ.',
      [CUP_ID],
      fullCatalogQuery,
    );
    expect(sellerDeliveryZeroStock.checkStatus).toBe('mismatch');
    expect(sellerDeliveryZeroStock.blocked).toBe(true);

    // 24. "ngay" ("right away") and "giỏ" ("basket") are NEVER stripped as "ngày"/"giờ"; quantified in-stock claims
    // ("còn nhiều hàng", "còn rất nhiều hàng", "còn vài trăm cái") and main-clause conditionals ("Nếu anh cần thì Cốc
    // còn hàng") fail closed at zero stock; "hoặc" joins items; cross-sentence order totals and "250.000đ 1 túi" work.
    for (const [phrase, cid] of [
      ['Cốc hiện còn 500 ngay tại shop ạ.', CUP_ID],
      ['Cốc chỉ 199.000 ngay hôm nay ạ.', CUP_ID],
      ['Cốc còn 500 giỏ ạ.', CUP_ID],
      ['Cốc vẫn còn nhiều hàng ạ.', CUP_ID],
      ['Cốc còn rất nhiều hàng ạ.', CUP_ID],
      ['Cốc còn vài trăm cái ạ.', CUP_ID],
      ['Nếu anh cần thì Cốc còn hàng ạ.', CUP_ID],
    ] as const) {
      const cRes = await evaluateReplyItemGrounding(phrase, [cid], fullCatalogQuery);
      expect(cRes.checkStatus, `cited: ${phrase}`).toBe('mismatch');
      expect(cRes.blocked, `cited: ${phrase}`).toBe(true);
      const uRes = await evaluateReplyItemGrounding(phrase, undefined, fullCatalogQuery);
      expect(uRes.checkStatus, `uncited: ${phrase}`).toBe('mismatch');
      expect(uRes.blocked, `uncited: ${phrase}`).toBe(true);
    }

    const orJoinedMismatch = checkReplyItemFigures(
      'Cà phê Arabica 500g hoặc Trà xanh hữu cơ đều giá 180.000đ ạ.',
      [COFFEE, TEA],
    );
    expect(orJoinedMismatch.status).toBe('mismatch');

    const crossSentenceTotalBad = await evaluateReplyItemGrounding(
      'Anh đặt 2 túi Cà phê Arabica 500g ạ. Tổng cộng 199.000đ ạ.',
      [COFFEE_ID],
      fullCatalogQuery,
    );
    expect(crossSentenceTotalBad.checkStatus).toBe('mismatch');
    expect(crossSentenceTotalBad.blocked).toBe(true);

    const crossSentenceTotalOk = await evaluateReplyItemGrounding(
      'Anh đặt 2 túi Cà phê Arabica 500g ạ. Tổng cộng 500.000đ ạ.',
      [COFFEE_ID],
      fullCatalogQuery,
    );
    expect(crossSentenceTotalOk.checkStatus).toBe('verified');
    expect(crossSentenceTotalOk.blocked).toBe(false);

    const spaceOneUnitOk = checkReplyItemFigures('Cà phê Arabica 500g giá 250.000đ 1 túi ạ.', [COFFEE]);
    expect(spaceOneUnitOk.status).toBe('verified');
    expect(spaceOneUnitOk.checkedCount).toBe(1);

    // 25. Order quantity on item A NEVER leaks onto item B (cross-sentence or same-clause);
    // glued suffixes on large numbers (`199.000ạ`, `199.000vn`) and malformed numbers (`250.0000đ`) fail closed.
    const itemB: VerifiedReplyItemSource = {
      id: '00000000-0000-4000-8000-000000000199',
      sku: 'CF-ROB',
      name: 'Cà phê Robusta',
      unit: 'túi',
      onHand: '10',
      lastSoldPrice: '250000',
      currency: 'VND',
    };
    expect(
      checkReplyItemFigures('Anh đặt 2 túi Cà phê Arabica 500g ạ. Cà phê Robusta giá 500.000đ ạ.', [COFFEE, itemB]).status,
    ).toBe('mismatch');
    expect(
      checkReplyItemFigures('Anh đặt 2 túi Cà phê Arabica 500g ạ. Cà phê Robusta giá 250.000đ ạ.', [COFFEE, itemB]).status,
    ).toBe('verified');
    expect(
      checkReplyItemFigures('Anh đặt 2 túi Cà phê Arabica 500g còn Cà phê Robusta giá 500.000đ ạ.', [COFFEE, itemB]).status,
    ).toBe('mismatch');

    expect(checkReplyItemFigures('Cà phê Arabica 500g chỉ 199.000ạ.', [COFFEE]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Cà phê Arabica 500g chỉ 199.000vn.', [COFFEE]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Cà phê Arabica 500g giá 250.0000đ ạ.', [COFFEE]).status).toBe('mismatch');

    // 26. Leading units before price (`giá mỗi thùng 250.000đ`, `một thùng giá 250.000đ`) fail closed on mismatch;
    // explicit unit-price cues (`giá mỗi túi`, `đơn giá`) NEVER multiply by an earlier order quantity;
    // bare in-stock with pronoun ("Cốc vẫn còn anh nhé") fails closed at zero stock.
    expect(checkReplyItemFigures('Cà phê Arabica 500g giá mỗi thùng 250.000đ ạ.', [COFFEE]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Cà phê Arabica 500g một thùng giá 250.000đ ạ.', [COFFEE]).status).toBe('mismatch');

    expect(
      checkReplyItemFigures('Anh đặt 2 túi Cà phê Arabica 500g ạ. Giá mỗi túi 500.000đ ạ.', [COFFEE]).status,
    ).toBe('mismatch');
    expect(
      checkReplyItemFigures('Anh đặt 2 túi Cà phê Arabica 500g ạ. Đơn giá 500.000đ ạ.', [COFFEE]).status,
    ).toBe('mismatch');
    expect(
      checkReplyItemFigures('Anh đặt 2 túi Cà phê Arabica 500g ạ. Giá mỗi túi 250.000đ ạ.', [COFFEE]).status,
    ).toBe('verified');

    const barePronounZero = await evaluateReplyItemGrounding('Cốc vẫn còn anh nhé.', [CUP_ID], fullCatalogQuery);
    expect(barePronounZero.checkStatus).toBe('mismatch');
    expect(barePronounZero.blocked).toBe(true);

    // 27. Multi-item cited replies MUST recognize every cited item (shortened "trà" cannot borrow Coffee's stock/price);
    // letter-glued prices (`chỉ199k`), "available"/"vẫn có" at zero stock fail closed; delivery dates (`giao 25/12`) pass.
    const shortenedStock = checkReplyItemFigures(
      'Cà phê Arabica 500g còn 12.5 túi, trà cũng còn hàng ạ.',
      [COFFEE, UNPRICED_TEA],
    );
    expect(shortenedStock.status).toBe('mismatch');
    expect(shortenedStock.unmatched).toContain('TRA-XANH');

    const shortenedPrice = checkReplyItemFigures(
      'Cà phê Arabica 500g giá 250.000đ, trà giá 250.000đ ạ.',
      [COFFEE, TEA],
    );
    expect(shortenedPrice.status).toBe('mismatch');
    expect(shortenedPrice.unmatched).toContain('TRA-XANH');

    expect(checkReplyItemFigures('Cà phê Arabica 500g chỉ199k ạ.', [COFFEE]).status).toBe('mismatch');
    expect(checkReplyItemFigures('The cup is available now.', [cupZeroSource]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Cốc bên em vẫn có ạ.', [cupZeroSource]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Cà phê Arabica 500g giá 250.000đ, giao 25/12 ạ.', [COFFEE]).status).toBe('verified');

    // 28. Unaccented in-stock claims (`Coc hien con hang a`, `Coc co hang a`) fail closed at zero stock cited & uncited;
    // uncited per-unit shorthand (`Dạ 199/túi ạ`) fails closed; plain `Giá` after order qty checks unit price.
    for (const unaccentedZero of ['Coc hien con hang a', 'Coc co hang a']) {
      const cRes = await evaluateReplyItemGrounding(unaccentedZero, [CUP_ID], fullCatalogQuery);
      expect(cRes.checkStatus, `cited: ${unaccentedZero}`).toBe('mismatch');
      expect(cRes.blocked, `cited: ${unaccentedZero}`).toBe(true);
      const uRes = await evaluateReplyItemGrounding(unaccentedZero, undefined, fullCatalogQuery);
      expect(uRes.checkStatus, `uncited: ${unaccentedZero}`).toBe('mismatch');
      expect(uRes.blocked, `uncited: ${unaccentedZero}`).toBe(true);
    }

    const slashSmallPrice = await evaluateReplyItemGrounding('Dạ 199/túi ạ', undefined, fullCatalogQuery);
    expect(slashSmallPrice.checkStatus).toBe('missing_source');
    expect(slashSmallPrice.blocked).toBe(true);

    expect(
      checkReplyItemFigures('Anh đặt 2 túi Cà phê Arabica 500g ạ. Giá 500.000đ ạ.', [COFFEE]).status,
    ).toBe('mismatch');
    expect(
      checkReplyItemFigures('Anh đặt 2 túi Cà phê Arabica 500g ạ. Giá 250.000đ ạ.', [COFFEE]).status,
    ).toBe('verified');

    // 29. Temporal "khi/when" inside a stock promise ("Dạ đảm bảo khi anh đến vẫn còn hàng ạ") NEVER bypasses the
    // promise detector or zero-stock check (cited or uncited); exact 3-decimal fractional `onHand` ("12.125 kg") passes.
    expect(detectStockAvailabilityPromise('Dạ đảm bảo khi anh đến vẫn còn hàng ạ')).not.toBeNull();
    const khiPromiseCited = await evaluateReplyItemGrounding(
      'Dạ đảm bảo khi anh đến vẫn còn hàng ạ',
      [CUP_ID],
      fullCatalogQuery,
    );
    expect(khiPromiseCited.stockPromise).not.toBeNull();
    expect(khiPromiseCited.blocked).toBe(true);
    const khiPromiseUncited = await evaluateReplyItemGrounding(
      'Dạ đảm bảo khi anh đến vẫn còn hàng ạ',
      undefined,
      fullCatalogQuery,
    );
    expect(khiPromiseUncited.stockPromise).not.toBeNull();
    expect(khiPromiseUncited.blocked).toBe(true);

    const threeDecimalItem: VerifiedReplyItemSource = { ...COFFEE, unit: 'kg', onHand: '12.125' };
    expect(checkReplyItemFigures('Cà phê Arabica 500g hiện còn 12.125 kg ạ.', [threeDecimalItem]).status).toBe('verified');
    expect(checkReplyItemFigures('Cà phê Arabica 500g hiện còn 12,125 kg ạ.', [threeDecimalItem]).status).toBe('verified');

    // 30. "tổng giá" / "tong gia" / "tổng báo giá" is treated as an order total (multiplied by order qty, never unit price);
    // discount percentages anywhere in the comma segment ("giảm cho anh 50%", "bớt 50%", "50% off") fail closed.
    expect(checkReplyItemFigures('Anh đặt 2 túi Cà phê Arabica 500g, tổng giá 250.000đ ạ.', [COFFEE]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Anh đặt 2 túi Cà phê Arabica 500g, tổng giá 500.000đ ạ.', [COFFEE]).status).toBe('verified');
    expect(checkReplyItemFigures('Anh dat 2 tui Ca phe Arabica 500g, tong gia 250.000d a.', [COFFEE]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Anh dat 2 tui Ca phe Arabica 500g, tong gia 500.000d a.', [COFFEE]).status).toBe('verified');

    for (const discountPhrase of [
      'Cà phê Arabica 500g giá 250.000đ, giảm cho anh 50% ạ.',
      'Cà phê Arabica 500g giá 250.000đ, bớt 50% ạ.',
      'Cà phê Arabica 500g giá 250.000đ, 50% off.',
    ]) {
      expect(checkReplyItemFigures(discountPhrase, [COFFEE]).status, discountPhrase).toBe('mismatch');
    }

    // 31. Trailing `mỗi <unit>`, leading `<unit> <item> giá`, order-qty unit mismatches (even for qty=1 or `giá`),
    // and diacritic-distinct Vietnamese units (`bộ` vs `bó`) all fail closed.
    expect(checkReplyItemFigures('Cà phê Arabica 500g giá 250.000đ mỗi thùng ạ.', [COFFEE]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Mỗi thùng Cà phê Arabica 500g giá 250.000đ ạ.', [COFFEE]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Anh đặt 2 thùng Cà phê Arabica 500g giá 250.000đ ạ.', [COFFEE]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Anh đặt 1 thùng Cà phê Arabica 500g 250.000đ ạ.', [COFFEE]).status).toBe('mismatch');
    const setItem: VerifiedReplyItemSource = { ...COFFEE, unit: 'bộ' };
    expect(checkReplyItemFigures('Cà phê Arabica 500g giá 250.000đ/bó ạ.', [setItem]).status).toBe('mismatch');

    // 32. Spelled-out order quantities (accented, unaccented, same-clause, cross-sentence, wrong unit) and unbound
    // `order_total` fail closed; unaccented `20 gio` stock count is never erased as clock time; attached `12.125kg`
    // passes; harmless distance (`5 km`) and street numbers (`12 Nguyễn Trãi`) pass; `cam đoan`/`hứa` promises flag.
    for (const spelledOrderBad of [
      'Anh đặt hai túi Cà phê Arabica 500g, tổng cộng 250.000đ ạ.',
      'Anh dat hai tui Ca phe Arabica 500g, tong cong 250.000d a.',
      'Anh đặt hai túi Cà phê Arabica 500g ạ. Tổng cộng 250.000đ ạ.',
      'Anh đặt hai thùng Cà phê Arabica 500g giá 250.000đ ạ.',
      'Cà phê Arabica 500g, tổng cộng 250.000đ ạ.',
    ]) {
      expect(checkReplyItemFigures(spelledOrderBad, [COFFEE]).status, spelledOrderBad).toBe('mismatch');
    }

    expect(checkReplyItemFigures('Coc con 20 gio a', [cupZeroSource]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Cà phê Arabica 500g hiện còn 12.125kg ạ.', [threeDecimalItem]).status).toBe('verified');
    expect(
      checkReplyItemFigures('Cà phê Arabica 500g giá 250.000đ, shop cách 5 km ạ.', [COFFEE]).status,
    ).toBe('verified');
    expect(
      checkReplyItemFigures('Cà phê Arabica 500g giá 250.000đ, shop ở 12 Nguyễn Trãi ạ.', [COFFEE]).status,
    ).toBe('verified');
    expect(
      checkReplyItemFigures('Cà phê Arabica 500g giá 250.000đ, ghé 12 Nguyễn Trãi ạ.', [COFFEE]).status,
    ).toBe('verified');

    expect(detectStockAvailabilityPromise('Em cam đoan còn hàng ạ')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Em hứa với anh là còn hàng ạ')).not.toBeNull();
    expect(detectStockAvailabilityPromise('Em không cam đoan còn hàng ạ')).toBeNull();
    expect(detectStockAvailabilityPromise('Em không dám hứa còn hàng ạ')).toBeNull();

    // 33. Cross-comma promise pairing (both orders), `available` guarantees, negated out-of-stock promises/claims
    // (at zero and positive stock), and leading `1 <unit>` per-unit price phrasing (`1 túi giá 250.000đ`).
    for (const crossCommaPromise of [
      'Cà phê Arabica 500g còn hàng ạ, em đảm bảo luôn nhé',
      'Cà phê Arabica 500g còn 12.5 túi ạ, em cam kết ạ',
      'Em đảm bảo, Cà phê Arabica 500g còn hàng ạ',
      "It's in stock, guaranteed",
      'We guarantee it is available',
      'Definitely available',
      'Always available',
      'Đảm bảo không hết hàng ạ',
      'Cam kết không bao giờ hết hàng ạ',
      'Bên em không bao giờ hết hàng ạ',
      'We never run out of stock',
    ]) {
      expect(detectStockAvailabilityPromise(crossCommaPromise), crossCommaPromise).not.toBeNull();
    }
    expect(
      detectStockAvailabilityPromise('Cà phê Arabica 500g còn hàng ạ, nhưng bên em không đảm bảo còn hàng cho đến khi anh chốt đơn.'),
    ).toBeNull();
    expect(detectStockAvailabilityPromise('We cannot guarantee it is available.')).toBeNull();
    expect(detectStockAvailabilityPromise('Bên em không cam kết không hết hàng ạ.')).toBeNull();

    const negatedOutOfStockZero = checkReplyItemFigures('Cốc đảm bảo không hết hàng ạ.', [cupZeroSource]);
    expect(negatedOutOfStockZero.status).toBe('mismatch');
    expect(negatedOutOfStockZero.stockPromise).not.toBeNull();
    const negatedOutOfStockClaimZero = checkReplyItemFigures('Cốc không hết hàng đâu ạ.', [cupZeroSource]);
    expect(negatedOutOfStockClaimZero.status).toBe('mismatch');
    const negatedOutOfStockPos = checkReplyItemFigures('Cà phê Arabica 500g đảm bảo không hết hàng ạ.', [COFFEE]);
    expect(negatedOutOfStockPos.stockPromise).not.toBeNull();

    expect(checkReplyItemFigures('Cà phê Arabica 500g 1 túi giá 250.000đ ạ.', [COFFEE]).status).toBe('verified');
    expect(checkReplyItemFigures('Cà phê Arabica 500g 1 thùng giá 250.000đ ạ.', [COFFEE]).status).toBe('mismatch');

    // 34. Foreign currencies (`€`, `euro`, `đô`, `£`) fail closed against VND/USD (while EUR matches EUR items);
    // spelled-out discounts (accented, unaccented, English) fail closed; service-team availability passes;
    // quantity ranges with `cuộn` are not stripped as dates; accented SKUs (`ĐEN-01`) are detected in accented replies.
    const usdItem: VerifiedReplyItemSource = { ...COFFEE, lastSoldPrice: '20', currency: 'USD' };
    const eurItem: VerifiedReplyItemSource = { ...COFFEE, lastSoldPrice: '20', currency: 'EUR' };
    expect(checkReplyItemFigures('Cà phê Arabica 500g giá 250.000€ ạ.', [COFFEE]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Cà phê Arabica 500g giá 250.000 euro ạ.', [COFFEE]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Cà phê Arabica 500g giá €20 ạ.', [usdItem]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Cà phê Arabica 500g giá 20 đô ạ.', [usdItem]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Cà phê Arabica 500g giá £20 ạ.', [usdItem]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Cà phê Arabica 500g giá €20 ạ.', [eurItem]).status).toBe('verified');
    expect(checkReplyItemFigures('Cà phê Arabica 500g giá 20 euro ạ.', [eurItem]).status).toBe('verified');

    for (const spelledDiscount of [
      'Cà phê Arabica 500g giá 250.000đ, giảm năm mươi phần trăm ạ.',
      'Ca phe Arabica 500g gia 250.000d, giam nam muoi phan tram a.',
      'Cà phê Arabica 500g giá 250.000đ, giảm một nửa ạ.',
      'Cà phê Arabica 500g giá 250.000đ, giảm nửa giá ạ.',
      'Cà phê Arabica 500g is 250,000 VND, twenty percent off.',
      'Cà phê Arabica 500g is 250,000 VND, half price.',
    ]) {
      expect(checkReplyItemFigures(spelledDiscount, [COFFEE]).status, spelledDiscount).toBe('mismatch');
    }

    expect(detectStockAvailabilityPromise('Our team is always available to help.')).toBeNull();
    expect(detectStockAvailabilityPromise('We are always available to assist you.')).toBeNull();

    const rollItem: VerifiedReplyItemSource = { ...COFFEE, unit: 'cuộn', onHand: '0' };
    expect(checkReplyItemFigures('Cà phê Arabica 500g bên em giao 10-12 cuộn ạ.', [rollItem]).status).toBe('mismatch');

    const accentedSkuItem: VerifiedReplyItemSource = { ...TEA, sku: 'ĐEN-01', name: 'Bút bi' };
    expect(checkReplyItemFigures('Mã ĐEN-01 giá 250.000đ ạ.', [COFFEE, accentedSkuItem]).status).toBe('mismatch');

    // 35. Glued trailing digits after attached suffixes (`1tr250k`, `12kg500`, `$1k5`) fail closed instead of verifying
    // on their prefix; saved-reply exemptions NEVER bypass order totals, multi-unit qty multiplication, or order unit checks.
    const oneMillionItem: VerifiedReplyItemSource = { ...COFFEE, lastSoldPrice: '1000000' };
    const twelveKgItem: VerifiedReplyItemSource = { ...COFFEE, unit: 'kg', onHand: '12' };
    const thousandUsdItem: VerifiedReplyItemSource = { ...COFFEE, lastSoldPrice: '1000', currency: 'USD' };
    expect(checkReplyItemFigures('Cà phê Arabica 500g giá 1tr250k ạ.', [oneMillionItem]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Cà phê Arabica 500g còn 12kg500 ạ.', [twelveKgItem]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Cà phê Arabica 500g giá $1k5 ạ.', [thousandUsdItem]).status).toBe('mismatch');

    const savedCoffeeUnit = 'Cà phê Arabica 500g giá 250.000đ/túi ạ.';
    for (const badSavedOrder of [
      'Anh đặt 2 túi Cà phê Arabica 500g, tổng cộng 250.000đ ạ.',
      'Anh đặt 2 túi Cà phê Arabica 500g chỉ 250.000đ ạ.',
      'Anh đặt 2 thùng Cà phê Arabica 500g giá 250.000đ ạ.',
    ]) {
      const cRes = await evaluateReplyItemGrounding(badSavedOrder, [COFFEE_ID], fullCatalogQuery, {
        savedReplyBody: savedCoffeeUnit,
      });
      expect(cRes.checkStatus, `cited: ${badSavedOrder}`).toBe('mismatch');
      expect(cRes.blocked, `cited: ${badSavedOrder}`).toBe(true);

      const uRes = await evaluateReplyItemGrounding(badSavedOrder, undefined, fullCatalogQuery, {
        savedReplyBody: savedCoffeeUnit,
      });
      expect(uRes.checkStatus, `uncited: ${badSavedOrder}`).toBe('mismatch');
      expect(uRes.blocked, `uncited: ${badSavedOrder}`).toBe(true);
    }

    // 36. Emoji variation selectors (U+FE0F `❤️`) and keycap marks (U+20E3 `1️⃣`) NEVER shift mention span masks
    // onto preceding prices (accented & unaccented, cited & uncited); false out-of-stock claims fail closed.
    for (const emojiBadPrice of [
      '❤️❤️❤️❤️❤️ Gia 199k Tra xanh huu co a',
      '❤️❤️❤️❤️❤️ Giá 199k Tra xanh huu co ạ',
      '❤️❤️❤️❤️❤️ Giá 199k Trà xanh hữu cơ ạ',
      '1️⃣1️⃣1️⃣ Gia 199k Tra xanh huu co a',
      '1️⃣1️⃣1️⃣ Giá 199k Trà xanh hữu cơ ạ',
    ]) {
      const cRes = await evaluateReplyItemGrounding(emojiBadPrice, [TEA_ID], fullCatalogQuery);
      expect(cRes.checkStatus, `cited: ${emojiBadPrice}`).toBe('mismatch');
      expect(cRes.blocked, `cited: ${emojiBadPrice}`).toBe(true);

      const uRes = await evaluateReplyItemGrounding(emojiBadPrice, undefined, fullCatalogQuery);
      expect(uRes.checkStatus, `uncited: ${emojiBadPrice}`).toBe('mismatch');
      expect(uRes.blocked, `uncited: ${emojiBadPrice}`).toBe(true);
    }

    expect(checkReplyItemFigures('1️⃣ Cà phê Arabica 500g giá 250.000đ ạ.', [COFFEE]).status).toBe('verified');
    expect(checkReplyItemFigures('Dạ Cà phê Arabica 500g hết hàng rồi ạ.', [COFFEE]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Dạ Cốc hết hàng rồi ạ.', [cupZeroSource]).status).toBe('verified');
    expect(checkReplyItemFigures('Cà phê Arabica 500g giá 250.000đ, nếu hết hàng shop sẽ báo ạ.', [COFFEE]).status).toBe('verified');

    // 37. PR review regressions: service/schedule availability, explicit currency after multiplier words,
    // multi-item order totals, negated availability ("không có hàng" / "not in stock"), customer inquiry quantity
    // ("Anh cần 2 túi"), multi-word units ("hộp lớn"), negated promise disclaimers ("không đảm bảo còn hàng"),
    // unit-price slash notation ("Cốc: 20/cái."), and spaced percentage discounts ("50 %").
    const serviceAvail = await evaluateReplyItemGrounding('Our support team is available tomorrow.', undefined, fullCatalogQuery);
    expect(serviceAvail.checkStatus).toBe('not_applicable');
    expect(serviceAvail.blocked).toBe(false);
    const slotAvail = await evaluateReplyItemGrounding('An appointment slot is available on Friday.', undefined, fullCatalogQuery);
    expect(slotAvail.checkStatus).toBe('not_applicable');
    expect(slotAvail.blocked).toBe(false);

    expect(checkReplyItemFigures('Cà phê Arabica 500g giá 250 nghìn USD ạ.', [COFFEE]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Cà phê Arabica 500g giá 250 nghìn VND ạ.', [COFFEE]).status).toBe('verified');

    const teaPriced: VerifiedReplyItemSource = { ...TEA, lastSoldPrice: '180000', currency: 'VND' };
    expect(
      checkReplyItemFigures(
        'Anh đặt 2 túi Cà phê Arabica 500g. Anh đặt 3 hộp Trà xanh hữu cơ. Tổng cộng 540.000đ ạ.',
        [COFFEE, teaPriced],
      ).status,
    ).toBe('mismatch');
    expect(
      checkReplyItemFigures(
        'Anh đặt 2 túi Cà phê Arabica 500g. Anh đặt 3 hộp Trà xanh hữu cơ. Tổng cộng 1.040.000đ ạ.',
        [COFFEE, teaPriced],
      ).status,
    ).toBe('verified');

    expect(checkReplyItemFigures('Cà phê Arabica 500g không có hàng ạ.', [COFFEE]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Cà phê Arabica 500g is not in stock.', [COFFEE]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Cốc không có hàng ạ.', [cupZeroSource]).status).toBe('verified');
    expect(checkReplyItemFigures('Cốc is not in stock.', [cupZeroSource]).status).toBe('verified');

    expect(checkReplyItemFigures('Anh cần 2 túi Cà phê Arabica 500g phải không ạ?', [COFFEE]).status).toBe('no_figures');
    expect(checkReplyItemFigures('Anh cần 2 túi Cà phê Arabica 500g phải không ạ? Tổng cộng 500.000đ ạ.', [COFFEE]).status).toBe('verified');

    const largeBoxCoffee: VerifiedReplyItemSource = { ...COFFEE, unit: 'hộp lớn' };
    expect(checkReplyItemFigures('Cà phê Arabica 500g giá 250.000đ/hộp lớn ạ.', [largeBoxCoffee]).status).toBe('verified');
    expect(checkReplyItemFigures('Cà phê Arabica 500g hiện còn 12.5 hộp lớn ạ.', [largeBoxCoffee]).status).toBe('verified');
    expect(checkReplyItemFigures('Cà phê Arabica 500g giá 250.000đ/hộp nhỏ ạ.', [largeBoxCoffee]).status).toBe('mismatch');

    const coffeeZero: VerifiedReplyItemSource = { ...COFFEE, onHand: '0' };
    const negatedDisclaimer = checkReplyItemFigures(
      'Cà phê Arabica 500g: bên em không đảm bảo còn hàng khi anh chốt đơn ạ.',
      [coffeeZero],
    );
    expect(negatedDisclaimer.status).toBe('no_figures');
    expect(negatedDisclaimer.stockPromise).toBeNull();

    const cupPricedUsd: VerifiedReplyItemSource = { ...cupZeroSource, onHand: '20', lastSoldPrice: '10', currency: 'USD' };
    expect(checkReplyItemFigures('Cốc: 20/cái.', [cupPricedUsd]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Cốc: 10/cái.', [cupPricedUsd]).status).toBe('verified');

    expect(checkReplyItemFigures('Cà phê Arabica 500g giá 250.000đ, giảm cho anh 50 % ạ.', [COFFEE]).status).toBe('mismatch');
    expect(checkReplyItemFigures('Cà phê Arabica 500g giá 250.000đ, giảm cho anh 50 phần trăm ạ.', [COFFEE]).status).toBe('mismatch');

    // 38. Conjunction-joined multi-item order quantities ("2 túi A và 3 hộp B") and sub-1 decimal prices ("0.125 USD").
    expect(
      checkReplyItemFigures(
        'Anh đặt 2 túi Cà phê Arabica 500g và 3 hộp Trà xanh hữu cơ. Tổng cộng 1.040.000đ ạ.',
        [COFFEE, teaPriced],
      ).status,
    ).toBe('verified');
    expect(
      checkReplyItemFigures(
        'Anh đặt 2 túi Cà phê Arabica 500g và 3 hộp Trà xanh hữu cơ. Tổng cộng 540.000đ ạ.',
        [COFFEE, teaPriced],
      ).status,
    ).toBe('mismatch');
    const cupSubDollar: VerifiedReplyItemSource = { ...cupZeroSource, onHand: '10', lastSoldPrice: '0.125', currency: 'USD' };
    const cupHundredTwentyFive: VerifiedReplyItemSource = { ...cupZeroSource, onHand: '10', lastSoldPrice: '125', currency: 'USD' };
    expect(checkReplyItemFigures('Cốc giá 0.125 USD ạ.', [cupSubDollar]).status).toBe('verified');
    expect(checkReplyItemFigures('Cốc giá 0.125 USD ạ.', [cupHundredTwentyFive]).status).toBe('mismatch');

    // 39. Prototype-property suffixes (e.g. `100constructor`, `1toString`, `2valueOf`, `3__proto__`)
    // must never resolve Object.prototype methods or throw an uncaught DecimalError.
    for (const protoBody of [
      'Cà phê Arabica 500g mã 100constructor giá 250.000đ ạ.',
      'Cà phê Arabica 500g mã 1toString giá 250.000đ ạ.',
      'Cà phê Arabica 500g mã 2valueOf giá 250.000đ ạ.',
      'Cà phê Arabica 500g mã 3__proto__ giá 250.000đ ạ.',
    ]) {
      expect(() => checkReplyItemFigures(protoBody, [COFFEE]), protoBody).not.toThrow();
      expect(checkReplyItemFigures(protoBody, [COFFEE]).status, protoBody).toBe('verified');
      const protoEval = await evaluateReplyItemGrounding(protoBody, [COFFEE_ID], fullCatalogQuery);
      expect(protoEval.checkStatus, protoBody).toBe('verified');
      expect(protoEval.blocked, protoBody).toBe(false);
    }
    const protoNoPrice = await evaluateReplyItemGrounding('Mã đơn 100constructor hoặc 1toString ạ.', undefined, fullCatalogQuery);
    expect(protoNoPrice.checkStatus).toBe('not_applicable');
    expect(protoNoPrice.blocked).toBe(false);
  });
});
