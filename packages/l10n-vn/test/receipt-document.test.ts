// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  extractVietnameseReceiptFields,
  parseVietnameseReceiptAmountToken,
  parseVietnameseReceiptDate,
} from '../src/index.ts';

describe('Vietnamese receipt deterministic parser (#5420 Stage 8A)', () => {
  it('parses Vietnamese worded, DMY, and ISO receipt dates while rejecting invalid calendar dates', () => {
    expect(parseVietnameseReceiptDate('Ngày 15 tháng 11 năm 2026')).toBe('2026-11-15');
    expect(parseVietnameseReceiptDate('Ngày hóa đơn: 05/08/2026')).toBe('2026-08-05');
    expect(parseVietnameseReceiptDate('Issued: 2026-09-21')).toBe('2026-09-21');
    expect(parseVietnameseReceiptDate('Ngày 31/02/2026')).toBeNull();
  });

  it('parses Vietnamese thousand-separated and decimal VND tokens via decimal.js without float drift', () => {
    expect(parseVietnameseReceiptAmountToken('1.250.000')).toBe('1250000');
    expect(parseVietnameseReceiptAmountToken('485,000')).toBe('485000');
    expect(parseVietnameseReceiptAmountToken('1.250.000,50')).toBe('1250000.5');
    expect(parseVietnameseReceiptAmountToken('320000.25')).toBe('320000.25');
    expect(parseVietnameseReceiptAmountToken('0')).toBeNull();
  });

  it('extracts vendor, invoice number, date, grand total, and category from airline and hotel invoices', () => {
    const airlineInvoice = [
      'HÓA ĐƠN GIÁ TRỊ GIA TĂNG',
      'Đơn vị bán hàng: TỔNG CÔNG TY HÀNG KHÔNG VIỆT NAM',
      'Số hóa đơn: 00458921',
      'Ngày 18 tháng 10 năm 2026',
      'Vé máy bay khứ hồi Hà Nội - Đà Nẵng',
      'Cộng tiền hàng: 2.200.000 VND',
      'Thuế GTGT (8%): 176.000 VND',
      'Tổng cộng tiền thanh toán: 2.376.000 VND',
    ].join('\n');

    const extracted = extractVietnameseReceiptFields(airlineInvoice);
    expect(extracted).toEqual({
      category: 'transport',
      vendorName: 'TỔNG CÔNG TY HÀNG KHÔNG VIỆT NAM',
      invoiceNumber: '00458921',
      expenseOn: '2026-10-18',
      amount: '2376000',
    });

    const hotelReceipt = [
      'KHÁCH SẠN MƯỜNG THANH GRAND ĐÀ NẴNG',
      'Invoice No: MT-2026-9912',
      'Check-out date: 20/10/2026',
      'Tiền phòng 2 đêm',
      'Grand Total: 1,850,000 VND',
    ].join('\n');

    expect(extractVietnameseReceiptFields(hotelReceipt)).toEqual({
      category: 'lodging',
      vendorName: 'KHÁCH SẠN MƯỜNG THANH GRAND ĐÀ NẴNG',
      invoiceNumber: 'MT-2026-9912',
      expenseOn: '2026-10-20',
      amount: '1850000',
    });
  });
});
