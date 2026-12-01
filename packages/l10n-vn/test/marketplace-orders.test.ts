// SPDX-License-Identifier: AGPL-3.0-only
// Marketplace order reports (#2515): the platform is told by its headers, the lines are read from an allow-list of columns, a status becomes a stage, and what cannot be read is named
// by its row. The grids are made in code (no real seller's file exists yet, #2521), with made-up buyers whose values must never come out.
import { describe, expect, it } from 'vitest';
import { findOrderColumns, isBuyerHeader, orderLines, readDay, readDecimal, stageOf, MARKETPLACE_PROFILES, type StatementGrid } from '../src/index.ts';

type Cell = string | { number: string };
function grid(rows: Cell[][], firstRow = 1): StatementGrid {
  const out = new Map<number, Map<number, { kind: string; value: string }>>();
  rows.forEach((cells, i) => {
    const row = new Map<number, { kind: string; value: string }>();
    cells.forEach((cell, col) => {
      const value = typeof cell === 'string' ? cell : cell.number;
      if (value !== '') row.set(col, { kind: typeof cell === 'string' ? 'text' : 'number', value });
    });
    if (row.size > 0) out.set(firstRow + i, row);
  });
  return out;
}

// The buyer columns these files carry, with values that must never be read.
const BUYER = ['Nguyễn Văn Mua', '0900000001', 'mua@example.com', '1 Phố Thử, Hà Nội'];

const SHOPEE_HEAD = ['Mã đơn hàng', 'Ngày đặt hàng', 'Trạng Thái Đơn Hàng', 'Người Mua', 'Số điện thoại', 'Địa chỉ nhận hàng', 'SKU phân loại hàng', 'Tên sản phẩm', 'Giá ưu đãi', 'Số lượng', 'Tổng giá bán (sản phẩm)'];
const shopeeRow = (order: string, status: string, sku: string, qty: string, price: string, total: string, date = '2026-10-30 14:05'): Cell[] => [order, date, status, BUYER[0] ?? '', BUYER[1] ?? '', BUYER[3] ?? '', sku, `Hàng ${sku}`, price, qty, total];

describe('telling a platform by its headers', () => {
  it('reads a Shopee file under a title row, by Vietnamese headers, and says what each field was read from', () => {
    const rows = grid([['Báo cáo đơn hàng', '', ''], SHOPEE_HEAD, shopeeRow('2610A1', 'Hoàn thành', 'QC-1', '2', '50.000', '100.000')]);
    const mapping = findOrderColumns(rows);
    expect(mapping?.profile.platform).toBe('shopee');
    expect(mapping?.headerRow).toBe(2);
    expect(mapping?.headers).toEqual(expect.arrayContaining([{ field: 'orderNo', header: 'Mã đơn hàng' }, { field: 'sku', header: 'SKU phân loại hàng' }, { field: 'amount', header: 'Tổng giá bán (sản phẩm)' }]));
    // No field names a buyer column, so none is claimed.
    expect(mapping?.headers.map((h) => h.header)).not.toEqual(expect.arrayContaining(['Người Mua', 'Số điện thoại', 'Địa chỉ nhận hàng']));
  });

  it('tells TikTok Shop by its English headers and Lazada by its camelCase ones', () => {
    const tiktok = grid([['Order ID', 'Order Status', 'Order Substatus', 'Seller SKU', 'Product Name', 'Quantity', 'SKU Unit Original Price', 'SKU Subtotal After Discount', 'Created Time', 'Recipient', 'Phone #']]);
    expect(findOrderColumns(tiktok)?.profile.platform).toBe('tiktok_shop');
    const lazada = grid([['orderNumber', 'orderItemId', 'status', 'createTime', 'itemName', 'sellerSku', 'unitPrice', 'paidPrice', 'customerName', 'shippingAddress']]);
    expect(findOrderColumns(lazada)?.profile.platform).toBe('lazada');
  });

  it('takes a file for no platform when no word of any is there, or two fit equally', () => {
    expect(findOrderColumns(grid([['Ngày', 'Nội dung', 'Số tiền ghi nợ', 'Số tiền ghi có']]))).toBeNull();
    // Order id, status, SKU and quantity alone are common to every platform: not a marker.
    expect(findOrderColumns(grid([['Order ID', 'Order Status', 'SKU', 'Quantity']]))).toBeNull();
  });

  it('denies buyer columns in claim even when their header contains a profile word as a substring (#2635 L3)', () => {
    // Buyer-prefixed headers placed ahead of real columns must never be claimed, so the real column wins (or null when absent).
    const withReal = grid([
      [
        'Mã đơn hàng',
        'Buyer SKU',
        'Customer Order Status',
        'Recipient Quantity',
        'Tên người nhận',
        'SĐT nhận hàng',
        'Địa chỉ giao hàng',
        'Email khách hàng',
        'Ghi chú đơn hàng',
        'SKU phân loại hàng',
        'Trạng Thái Đơn Hàng',
        'Số lượng',
        'Tên sản phẩm',
        'Thời gian giao hàng cho đơn vị vận chuyển',
      ],
      ['2611A1', BUYER[0] ?? '', BUYER[0] ?? '', BUYER[0] ?? '', BUYER[0] ?? '', BUYER[1] ?? '', BUYER[3] ?? '', BUYER[2] ?? '', BUYER[0] ?? '', 'SKU-1', 'Hoàn thành', '2', 'Áo thun', '2026-11-01'],
    ]);
    const mapped = findOrderColumns(withReal);
    expect(mapped?.profile.platform).toBe('shopee');
    expect(mapped?.columns.sku).toBe(9);
    expect(mapped?.columns.status).toBe(10);
    expect(mapped?.columns.quantity).toBe(11);
    expect(mapped?.columns.itemName).toBe(12);
    expect(mapped?.columns.shippedAt).toBe(13);

    // When no genuine SKU/variation column exists, buyer headers containing "sku" or "variation" stay unclaimed (null).
    const withoutRealSku = grid([
      ['Mã đơn hàng', 'Trạng Thái Đơn Hàng', 'Số lượng', 'Buyer SKU', 'Buyer Variation', 'Customer Name', 'customerEmail', 'SĐTNhanHang', 'Shipping Name', 'Buyer Note', 'Buyer Message', 'Mã khách hàng'],
      ['2611A2', 'Hoàn thành', '1', 'secret-buyer-sku', 'secret-var', BUYER[0] ?? '', BUYER[2] ?? '', BUYER[1] ?? '', BUYER[0] ?? '', 'giao gap', 'goi truoc', 'KH001'],
    ]);
    const stripped = findOrderColumns(withoutRealSku);
    expect(stripped?.profile.platform).toBe('shopee');
    expect(stripped?.columns.sku).toBeNull();
    expect(stripped?.columns.variation).toBeNull();
    expect(stripped?.columns.itemName).toBeNull();
    const read = stripped && orderLines(withoutRealSku, stripped, 100);
    expect(read?.lines).toHaveLength(1);
    expect(read?.lines[0]?.sku).toBeNull();
    expect(JSON.stringify(read)).not.toContain('secret-buyer-sku');
    expect(JSON.stringify(read)).not.toContain('secret-var');
    expect(JSON.stringify(read)).not.toContain('giao gap');
    expect(JSON.stringify(read)).not.toContain('goi truoc');
    expect(JSON.stringify(read)).not.toContain('KH001');
    for (const buyer of BUYER) expect(JSON.stringify(read)).not.toContain(buyer);

    // Seller-side and shipping headers containing substrings like "van chuyen" ("huyen") or "nguoi ban" remain claimed on TikTok Shop too.
    const tiktok = grid([
      ['Order ID', 'Order Status', 'Order Substatus', 'Buyer SKU', 'Seller SKU', 'Product Name', 'Quantity', 'Buyer Variation', 'Thời gian giao cho vận chuyển'],
      ['TT-1', 'Completed', 'Completed', 'BUYER-VAL', 'SELLER-1', 'Mũ', '1', 'RED-BUYER', '2026-11-02'],
    ]);
    const tiktokMap = findOrderColumns(tiktok);
    expect(tiktokMap?.profile.platform).toBe('tiktok_shop');
    expect(tiktokMap?.columns.sku).toBe(4);
    expect(tiktokMap?.columns.variation).toBeNull();
    expect(tiktokMap?.columns.shippedAt).toBe(8);
  });

  it('handles long uppercase headers in linear time without ReDoS', () => {
    expect(isBuyerHeader('HTMLParser')).toBe(false);
    expect(isBuyerHeader('SDTNhanHang')).toBe(true);
    expect(isBuyerHeader('SĐTNhanHang')).toBe(true);
    const longUpper = 'A'.repeat(250_000);
    const startHeader = performance.now();
    expect(isBuyerHeader(longUpper)).toBe(false);
    expect(performance.now() - startHeader).toBeLessThan(50);

    const rows = grid([['Mã đơn hàng', 'Số lượng', longUpper]]);
    const startFind = performance.now();
    const mapping = findOrderColumns(rows);
    expect(performance.now() - startFind).toBeLessThan(50);
    expect(mapping?.profile.platform).toBe('shopee');
    expect(mapping?.columns.orderNo).toBe(0);
    expect(mapping?.columns.quantity).toBe(1);
    expect(mapping?.columns.sku).toBeNull();
  });

  it('keeps every profile unconfirmed and versioned until a real file confirms it (#2521)', () => {
    expect(MARKETPLACE_PROFILES.map((p) => p.confirmed)).toEqual([false, false, false]);
    expect(MARKETPLACE_PROFILES.every((p) => /-\d{4}-\d{2}-[a-z]$/.test(p.version))).toBe(true);
  });
});

describe('the lines of a Shopee file', () => {
  const shopee = MARKETPLACE_PROFILES[0] as (typeof MARKETPLACE_PROFILES)[number];
  const read = (rows: Cell[][]) => {
    const g = grid(rows);
    const mapping = findOrderColumns(g);
    if (!mapping) throw new Error('no mapping');
    const result = orderLines(g, mapping, 5000);
    if (!result) throw new Error('too many');
    return result;
  };

  it('reads the allow-listed columns as decimals and days, and nothing of the buyer', () => {
    const result = read([SHOPEE_HEAD, shopeeRow('2610A1', 'Hoàn thành', 'QC-1', '2', '50.000', '100.000'), shopeeRow('2610A2', 'Đã hủy', 'QC-2', '1', '1.234.567,50', '1.234.567,50', '30/10/2026')]);
    expect(result.lines).toEqual([
      expect.objectContaining({ orderNo: '2610A1', lineKey: 'QC-1', stage: 'completed', sku: 'QC-1', quantity: '2', unitPrice: '50000', amount: '100000', orderedAt: '2026-10-30' }),
      expect.objectContaining({ orderNo: '2610A2', stage: 'cancelled', quantity: '1', unitPrice: '1234567.5', amount: '1234567.5', orderedAt: '2026-10-30' }),
    ]);
    const everything = JSON.stringify(result.lines);
    for (const buyer of BUYER) expect(everything).not.toContain(buyer);
  });

  it('reads the completion column as the day of delivery, and reads a completion cell that is no day as none', () => {
    const head = ['Mã đơn hàng', 'Ngày đặt hàng', 'Thời gian hoàn thành đơn hàng', 'Trạng Thái Đơn Hàng', 'SKU phân loại hàng', 'Tên sản phẩm', 'Giá ưu đãi', 'Số lượng', 'Tổng giá bán (sản phẩm)'];
    const line = (order: string, completed: string, status: string): Cell[] => [order, '2026-10-30', completed, status, 'QC-1', 'Hàng QC-1', '50.000', '2', '100.000'];
    const result = read([head, line('D1', '02/11/2026 09:00', 'Hoàn thành'), line('D2', '', 'Hoàn thành'), line('D3', 'hôm qua', 'Hoàn thành')]);
    expect(result.lines.map((l) => [l.orderNo, l.deliveredAt])).toEqual([
      ['D1', '2026-11-02'],
      ['D2', null],
      ['D3', null],
    ]);
    expect(result.skipped).toEqual([]);
    // A file with no completion column gives no day for any line.
    expect(read([SHOPEE_HEAD, shopeeRow('2610A1', 'Hoàn thành', 'QC-1', '2', '50.000', '100.000')]).lines.map((l) => l.deliveredAt)).toEqual([null]);
  });

  it('names a row it cannot read by its number and stops short of guessing', () => {
    const result = read([
      SHOPEE_HEAD,
      shopeeRow('2610B1', 'Hoàn thành', 'QC-1', '0', '50.000', '0'),
      shopeeRow('2610B2', 'Hoàn thành', 'QC-1', '2', '50k', '100.000'),
      shopeeRow('2610B3', 'Hoàn thành', 'QC-1', '2', '50.000', '100.000', 'hôm qua'),
      shopeeRow('2610B4', 'Hoàn thành', 'QC-1', '1', '50.000', '50.000'),
      ['', '', 'Tổng cộng'],
    ]);
    expect(result.skipped).toEqual([
      { rowNo: 2, reason: 'bad_quantity' },
      { rowNo: 3, reason: 'bad_amount' },
      { rowNo: 4, reason: 'bad_date' },
      { rowNo: 6, reason: 'no_order_no' },
    ]);
    expect(result.lines.map((l) => l.orderNo)).toEqual(['2610B4']);
  });

  it('refuses an id a spreadsheet already turned into a number with lost digits', () => {
    const result = read([SHOPEE_HEAD, [{ number: '2610123456789012345' }, '2026-10-30', 'Hoàn thành', '', '', '', 'QC-1', 'x', '1', '1', '1']]);
    expect(result.skipped).toEqual([{ rowNo: 2, reason: 'bad_id' }]);
    expect(result.lines).toEqual([]);
    // A text id that looks like a number in exponent form is one too; an order number that merely has an E in it is not.
    const exponent = read([SHOPEE_HEAD, shopeeRow('2.61E+18', 'Hoàn thành', 'QC-1', '1', '1', '1'), shopeeRow('3E+18', 'Hoàn thành', 'QC-1', '1', '1', '1'), shopeeRow('E1', 'Hoàn thành', 'QC-1', '1', '1', '1'), shopeeRow('2610E1', 'Hoàn thành', 'QC-1', '1', '1', '1')]);
    expect(exponent.skipped).toEqual([
      { rowNo: 2, reason: 'bad_id' },
      { rowNo: 3, reason: 'bad_id' },
    ]);
    expect(exponent.lines.map((l) => l.orderNo)).toEqual(['E1', '2610E1']);
  });

  it('gives a second row of the same product in one order its own line, and lists a status it does not know', () => {
    const result = read([SHOPEE_HEAD, shopeeRow('2610C1', 'Trạng thái lạ', 'QC-1', '1', '1', '1'), shopeeRow('2610C1', 'Trạng thái lạ', 'QC-1', '1', '1', '1')]);
    expect(result.lines.map((l) => l.lineKey)).toEqual(['QC-1', 'QC-1#2']);
    expect(result.lines.map((l) => l.stage)).toEqual(['unknown', 'unknown']);
    expect(result.unknownStatuses).toEqual(['Trạng thái lạ']);
  });

  it('avoids lineKey collisions between generated "#N" suffixes and literal "X#N" rows in either order (#4288)', () => {
    const forward = read([
      SHOPEE_HEAD,
      shopeeRow('2610C2', 'Hoàn thành', 'QC-1', '1', '1', '1'),
      shopeeRow('2610C2', 'Hoàn thành', 'QC-1', '1', '1', '1'),
      shopeeRow('2610C2', 'Hoàn thành', 'QC-1#2', '1', '1', '1'),
    ]);
    expect(forward.lines.map((l) => l.lineKey)).toEqual(['QC-1', 'QC-1#2', 'QC-1#2#2']);
    expect(new Set(forward.lines.map((l) => l.lineKey)).size).toBe(3);

    const reverse = read([
      SHOPEE_HEAD,
      shopeeRow('2610C3', 'Hoàn thành', 'QC-1#2', '1', '1', '1'),
      shopeeRow('2610C3', 'Hoàn thành', 'QC-1', '1', '1', '1'),
      shopeeRow('2610C3', 'Hoàn thành', 'QC-1', '1', '1', '1'),
    ]);
    expect(reverse.lines.map((l) => l.lineKey)).toEqual(['QC-1#2', 'QC-1', 'QC-1#3']);
    expect(new Set(reverse.lines.map((l) => l.lineKey)).size).toBe(3);

    const repeated = read([
      SHOPEE_HEAD,
      shopeeRow('2610C4', 'Hoàn thành', 'QC-1#2', '1', '1', '1'),
      shopeeRow('2610C4', 'Hoàn thành', 'QC-1', '1', '1', '1'),
      shopeeRow('2610C4', 'Hoàn thành', 'QC-1', '1', '1', '1'),
      shopeeRow('2610C4', 'Hoàn thành', 'QC-1#2', '1', '1', '1'),
      shopeeRow('2610C5', 'Hoàn thành', 'QC-1', '1', '1', '1'),
      shopeeRow('2610C5', 'Hoàn thành', 'QC-1', '1', '1', '1'),
    ]);
    expect(repeated.lines.map((l) => [l.orderNo, l.lineKey])).toEqual([
      ['2610C4', 'QC-1#2'],
      ['2610C4', 'QC-1'],
      ['2610C4', 'QC-1#3'],
      ['2610C4', 'QC-1#2#2'],
      ['2610C5', 'QC-1'],
      ['2610C5', 'QC-1#2'],
    ]);

    // Collision guard also respects MAX_KEY (120) when advancing past an existing explicit lineKey.
    const explicitHead = ['Mã đơn hàng', 'Mã dòng đơn hàng', 'Ngày đặt hàng', 'Trạng Thái Đơn Hàng', 'SKU phân loại hàng', 'Tên sản phẩm', 'Giá ưu đãi', 'Số lượng', 'Tổng giá bán (sản phẩm)'];
    const explicitRow = (order: string, lineKey: string): Cell[] => [order, lineKey, '2026-11-20', 'Hoàn thành', 'QC-1', 'Áo', '50000', '1', '50000'];
    const k118 = 'K'.repeat(118);
    const k119 = 'M'.repeat(119);
    const maxKeyRes = read([
      explicitHead,
      explicitRow('2610C6', `${k118}#2`),
      explicitRow('2610C6', k118),
      explicitRow('2610C6', k118),
      explicitRow('2610C7', k119),
      explicitRow('2610C7', k119),
    ]);
    expect(maxKeyRes.lines.map((l) => [l.orderNo, l.lineKey])).toEqual([
      ['2610C6', `${k118}#2`],
      ['2610C6', k118],
      ['2610C6', `${k118}#3`],
      ['2610C7', k119],
    ]);
    expect(maxKeyRes.skipped).toEqual([{ rowNo: 6, reason: 'too_long' }]);
  });

  it('reads a number cell as Excel stored it: a point is a decimal mark, never a thousands mark', () => {
    // 1.234 in a number cell is one and 234 thousandths; the same characters typed as text are 1234 in Vietnamese notation.
    expect(readDecimal({ kind: 'number', value: '1.234' })).toBe('1.234');
    expect(readDecimal({ kind: 'text', value: '1.234' })).toBe('1234');
    expect(readDecimal({ kind: 'number', value: '0.5' })).toBe('0.5');
    expect(readDecimal({ kind: 'number', value: '-2.250' })).toBe('-2.250');
    expect(readDecimal({ kind: 'number', value: '1e+21' })).toBe('bad');
    const stored = read([SHOPEE_HEAD, ['2610D1', '2026-10-30', 'Đang giao', '', '', '', 'QC-1', 'x', { number: '50000' }, { number: '1.234' }, { number: '61700' }]]);
    expect(stored.lines.map((l) => l.quantity)).toEqual(['1.234']);
  });

  it('keeps a quantity and an amount within what the table holds: a float tail is rounded, a number too big is refused', () => {
    const row = (order: string, qty: string, price: string): Cell[] => shopeeRow(order, 'Đang giao', 'QC-1', qty, price, price);
    const result = read([
      SHOPEE_HEAD,
      row('2610F1', '1', '33333.333333333336'),
      row('2610F2', '0.1234567', '1'),
      row('2610F3', '123456789012345', '1'),
      row('2610F4', '1', '12345678901234567'),
      row('2610F5', '2.500000', '0.00005'),
    ]);
    expect(result.skipped.map((s) => [s.rowNo, s.reason])).toEqual([
      [3, 'bad_quantity'],
      [4, 'bad_quantity'],
      [5, 'bad_amount'],
    ]);
    expect(result.lines.map((l) => [l.orderNo, l.quantity, l.unitPrice])).toEqual([
      ['2610F1', '1', '33333.3333'],
      ['2610F5', '2.5', '0.0001'],
    ]);
  });

  it('does not take a completed order for a return, nor a return still asked, refused or withdrawn for one that came back', () => {
    expect(stageOf(shopee, 'Đã hoàn thành')).toBe('completed');
    // Money back is not goods back: a refund alone moves no stock, and a return still asked for is not one that came back.
    expect(stageOf(shopee, 'Đã hoàn tiền')).toBe('unknown');
    expect(stageOf(shopee, 'Yêu cầu trả hàng')).toBe('unknown');
    expect(stageOf(shopee, 'Đang trả hàng')).toBe('unknown');
    expect(stageOf(shopee, 'Đã trả hàng')).toBe('returned');
    const head = [...SHOPEE_HEAD, 'Trạng thái Trả hàng/Hoàn tiền'];
    const line = (order: string, returnStatus: string): Cell[] => [...shopeeRow(order, 'Đang giao', 'QC-1', '1', '1', '1'), returnStatus];
    const result = read([
      head,
      line('R1', 'Return requested'),
      line('R2', 'Return rejected'),
      line('R3', 'Yêu cầu bị từ chối'),
      line('R4', 'Đang xử lý'),
      line('R5', 'Return cancelled'),
      line('R6', 'Không có'),
      line('R7', 'Hoàn thành'),
      line('R8', 'Return completed'),
      line('R9', 'Refunded'),
    ]);
    expect(result.lines.map((l) => [l.orderNo, l.stage])).toEqual([
      ['R1', 'shipped'],
      ['R2', 'shipped'],
      ['R3', 'shipped'],
      ['R4', 'shipped'],
      ['R5', 'shipped'],
      ['R6', 'shipped'],
      ['R7', 'returned'],
      ['R8', 'returned'],
      ['R9', 'shipped'],
    ]);
  });

  it('keeps a long key short and distinct, and refuses a SKU past its length', () => {
    const sku = 'S'.repeat(100);
    const line = (order: string, itemSku: string, variation: string): Cell[] => [...shopeeRow(order, 'Đang giao', itemSku, '1', '1', '1'), variation];
    const long = 'Áo thun cổ tròn cotton '.repeat(5);
    const result = read([
      [...SHOPEE_HEAD, 'Tên phân loại hàng'],
      // A SKU of the full length is kept whole; one a character longer is refused.
      line('2610E1', sku, ''),
      line('2610E2', 'T'.repeat(101), ''),
      // A seller with no SKU: the key is the product name and the variation, long. Two variations that differ only at the end must stay two keys, and a repeat of one gets its '#2'.
      line('2610E3', '', `${long}Đỏ`),
      line('2610E3', '', `${long}Xanh`),
      line('2610E3', '', `${long}Xanh`),
      line('2610E4', 'OK-1', 'Đỏ'),
    ]);
    expect(result.skipped.map((s) => [s.rowNo, s.reason])).toEqual([[3, 'too_long']]);
    expect(result.lines.map((l) => l.orderNo)).toEqual(['2610E1', '2610E3', '2610E3', '2610E3', '2610E4']);
    const keys = result.lines.map((l) => l.lineKey);
    expect(keys[0]).toBe(sku);
    expect(keys.slice(1, 4).every((k) => k.length <= 120)).toBe(true);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys[3]).toMatch(/#2$/);
    expect(keys[4]).toBe('OK-1|Đỏ');
  });

  it('answers null for a file with more lines than the cap', () => {
    const g = grid([SHOPEE_HEAD, shopeeRow('1', 'Hoàn thành', 'A', '1', '1', '1'), shopeeRow('2', 'Hoàn thành', 'A', '1', '1', '1')]);
    const mapping = findOrderColumns(g);
    expect(mapping && orderLines(g, mapping, 1)).toBeNull();
  });

  it('reads an explicit Shopee line key column directly regardless of duplicate SKUs, mirrors or row order, and never mistakes package id for it', () => {
    const head = ['Mã đơn hàng', 'Mã dòng đơn hàng', 'Ngày đặt hàng', 'Trạng Thái Đơn Hàng', 'Mã đóng gói', 'SKU phân loại hàng', 'Tên sản phẩm', 'Giá ưu đãi', 'Số lượng', 'Tổng giá bán (sản phẩm)'];
    const row = (order: string, lineKey: string, pkg: string, sku: string, itemName: string, status: string, qty: string): Cell[] => [
      order,
      lineKey,
      '2026-11-20',
      status,
      pkg,
      sku,
      itemName,
      '50000',
      qty,
      String(Number(qty) * 50000),
    ];
    // Package id ("Mã đóng gói") is shared across siblings and must not be claimed as lineKey; "Mã dòng đơn hàng" is claimed instead.
    const forward = read([
      head,
      row('S1', '100-1', 'PKG-1', 'SAME', 'Áo', 'Hoàn thành', '1'),
      row('S1', '100-2', 'PKG-1', 'SAME', 'Áo', 'Hoàn trả', '2'),
      row('S2', '200-1', 'PKG-2', 'A|', 'Khác', 'Hoàn thành', '1'),
      row('S2', '200-2', 'PKG-2', '', 'A', 'Hoàn trả', '2'),
      row('S3', '300-1', 'PKG-3', "'=A|", 'Khác', 'Hoàn thành', '1'),
      row('S3', '300-2', 'PKG-3', '', "'=A", 'Hoàn trả', '2'),
    ]);
    expect(forward.mapping.headers).toContainEqual({ field: 'lineKey', header: 'Mã dòng đơn hàng' });
    expect(forward.lines.map((l) => [l.orderNo, l.lineKey, l.quantity, l.stage])).toEqual([
      ['S1', '100-1', '1', 'completed'],
      ['S1', '100-2', '2', 'returned'],
      ['S2', '200-1', '1', 'completed'],
      ['S2', '200-2', '2', 'returned'],
      ['S3', '300-1', '1', 'completed'],
      ['S3', '300-2', '2', 'returned'],
    ]);
    // Reordering rows (returned first, as the Shopee adapter writes) keeps the exact same lineKey per line.
    const reversed = read([
      head,
      row('S1', '100-2', 'PKG-1', 'SAME', 'Áo', 'Hoàn trả', '2'),
      row('S1', '100-1', 'PKG-1', 'SAME', 'Áo', 'Hoàn thành', '1'),
    ]);
    expect(reversed.lines.map((l) => [l.lineKey, l.quantity, l.stage])).toEqual([
      ['100-2', '2', 'returned'],
      ['100-1', '1', 'completed'],
    ]);
    // A file that only has "Mã đóng gói" (no "Mã dòng đơn hàng") leaves lineKey unmapped and falls back to SKU.
    const noLineKey = read([
      ['Mã đơn hàng', 'Ngày đặt hàng', 'Trạng Thái Đơn Hàng', 'Mã đóng gói', 'SKU phân loại hàng', 'Tên sản phẩm', 'Giá ưu đãi', 'Số lượng', 'Tổng giá bán (sản phẩm)'],
      ['S4', '2026-11-20', 'Hoàn thành', 'PKG-4', 'QC-1', 'Áo', '50000', '1', '50000'],
      ['S4', '2026-11-20', 'Hoàn thành', 'PKG-4', 'QC-1', 'Áo', '50000', '2', '100000'],
    ]);
    expect(noLineKey.mapping.columns.lineKey).toBeNull();
    expect(noLineKey.lines.map((l) => [l.lineKey, l.quantity])).toEqual([
      ['QC-1', '1'],
      ['QC-1#2', '2'],
    ]);
    // Explicit lineKey up to 120 chars is kept verbatim; over 120 chars or an Excel-broken numeric id is refused.
    const exact120 = 'K'.repeat(120);
    const bounds = read([
      head,
      row('B1', exact120, 'PKG', 'QC-1', 'Áo', 'Hoàn thành', '1'),
      row('B2', 'K'.repeat(121), 'PKG', 'QC-1', 'Áo', 'Hoàn thành', '1'),
      ['B3', { number: '2610123456789012345' }, '2026-11-20', 'Hoàn thành', 'PKG', 'QC-1', 'Áo', '50000', '1', '50000'],
    ]);
    expect(bounds.lines.map((l) => [l.orderNo, l.lineKey])).toEqual([['B1', exact120]]);
    expect(bounds.skipped).toEqual([
      { rowNo: 3, reason: 'too_long' },
      { rowNo: 4, reason: 'bad_id' },
    ]);
  });
});

describe('a Lazada file, one row per unit', () => {
  it('keeps each unit as a line of one under its item id, with the quantity of the unit', () => {
    const g = grid([
      ['orderNumber', 'orderItemId', 'status', 'createTime', 'itemName', 'sellerSku', 'unitPrice', 'paidPrice', 'customerName', 'customerEmail', 'shippingAddress'],
      ['9001', '9001001', 'delivered', '30 Oct 2026 13:23', 'Gói quảng cáo', 'QC', '100000', '90000', BUYER[0] ?? '', BUYER[2] ?? '', BUYER[3] ?? ''],
      ['9001', '9001002', 'shipped', '30 Oct 2026 13:23', 'Gói quảng cáo', 'QC', '100000', '90000', BUYER[0] ?? '', BUYER[2] ?? '', BUYER[3] ?? ''],
      ['9002', '9002001', 'ready_to_ship', '31 Oct 2026 08:00', 'Gói quảng cáo', 'QC', '100000', '100000', BUYER[0] ?? '', BUYER[2] ?? '', BUYER[3] ?? ''],
    ]);
    const mapping = findOrderColumns(g);
    expect(mapping?.profile.platform).toBe('lazada');
    const result = mapping && orderLines(g, mapping, 5000);
    expect(result?.lines.map((l) => [l.orderNo, l.lineKey, l.quantity, l.stage, l.orderedAt, l.amount])).toEqual([
      ['9001', '9001001', '1', 'completed', '2026-10-30', '90000'],
      ['9001', '9001002', '1', 'shipped', '2026-10-30', '90000'],
      ['9002', '9002001', '1', 'placed', '2026-10-31', '100000'],
    ]);
    for (const buyer of BUYER) expect(JSON.stringify(result)).not.toContain(buyer);
  });
});

describe('numbers, days and statuses', () => {
  it('reads Vietnamese and English numbers exactly and refuses what is not one', () => {
    const num = (value: string) => readDecimal({ kind: 'text', value });
    expect(num('1.234.567')).toBe('1234567');
    expect(num('1,234,567.50')).toBe('1234567.50');
    expect(num('1.234.567,5')).toBe('1234567.5');
    expect(num('1234567.5')).toBe('1234567.5');
    expect(num('0,5')).toBe('0.5');
    expect(num('12.5')).toBe('12.5');
    expect(num('50.000 ₫')).toBe('50000');
    expect(num('-1.000')).toBe('-1000');
    expect(num('(2.500)')).toBe('-2500');
    expect(num('')).toBeNull();
    for (const bad of ['abc', '1e3', '1..2', '12,34,56', '--1', '1,2,3']) expect(num(bad), bad).toBe('bad');
    expect(readDecimal({ kind: 'number', value: '1000000' })).toBe('1000000');
  });

  it('reads the day of the date forms the platforms write', () => {
    const day = (value: string) => readDay({ kind: 'text', value });
    expect(day('2026-10-30 14:05:00')).toBe('2026-10-30');
    expect(day('30/10/2026 14:05')).toBe('2026-10-30');
    expect(day('30-10-2026')).toBe('2026-10-30');
    expect(day('30 May 2026 13:23')).toBe('2026-05-30');
    expect(day('31/02/2026')).toBeNull();
    expect(day('2026-13-01')).toBeNull();
    expect(day('hôm qua')).toBeNull();
  });

  it('puts a status in its stage, a handed-over parcel before a delivered one, and an unknown word in none', () => {
    const shopee = MARKETPLACE_PROFILES[0];
    if (!shopee) throw new Error('no profile');
    expect(stageOf(shopee, 'Đã giao cho đơn vị vận chuyển')).toBe('shipped');
    expect(stageOf(shopee, 'Đã giao')).toBe('completed');
    expect(stageOf(shopee, 'Đang giao')).toBe('shipped');
    expect(stageOf(shopee, 'Đã hủy')).toBe('cancelled');
    expect(stageOf(shopee, 'Chờ xác nhận')).toBe('placed');
    expect(stageOf(shopee, 'Đã hoàn trả')).toBe('returned');
    expect(stageOf(shopee, 'Chưa rõ')).toBe('unknown');
    expect(stageOf(shopee, '')).toBe('unknown');
  });
});
