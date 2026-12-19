// SPDX-License-Identifier: AGPL-3.0-only
// Wave 32C Slice 1 (#10251): Unit tests for decimal.js VND/FX conversion and description truncation helpers.
import { describe, expect, it } from 'vitest';
import {
  buildPassthroughLineDescription,
  buildVoucherDescription,
  convertExpenseToInvoiceUnitPriceVnd,
  convertExpenseToWholeVnd,
} from '../src/expense-finance-handoff.ts';

describe('Wave 32C Slice 1: expense Finance handoff decimal & FX helpers (#10251)', () => {
  it('rounds VND amounts half-up to whole dong without JS float drift and rejects unexpected exchangeRate', () => {
    expect(convertExpenseToWholeVnd('2500000.5000', 'VND', undefined)).toEqual({
      vndAmount: '2500001',
      appliedRate: null,
      originalAmount: '2500000.5000',
    });
    expect(convertExpenseToWholeVnd('2500000.4999', 'VND', null)).toEqual({
      vndAmount: '2500000',
      appliedRate: null,
      originalAmount: '2500000.4999',
    });

    expect(() => convertExpenseToWholeVnd('0.4000', 'VND', undefined)).toThrowError(
      /lớn hơn 0 đồng/,
    );
    expect(() => convertExpenseToWholeVnd('100000.0000', 'VND', '1')).toThrowError(
      /không sử dụng tỷ giá quy đổi/,
    );
  });

  it('requires explicit human exchangeRate for USD/EUR and converts via decimal.js', () => {
    expect(() => convertExpenseToWholeVnd('125.5000', 'USD', undefined)).toThrowError(
      /bắt buộc nhập tỷ giá quy đổi/,
    );
    expect(() => convertExpenseToWholeVnd('125.5000', 'EUR', null)).toThrowError(
      /bắt buộc nhập tỷ giá quy đổi/,
    );

    // 19.99 * 25450.5 = 508755.495 -> rounds half-up to 508755
    expect(convertExpenseToWholeVnd('19.9900', 'USD', '25450.5')).toEqual({
      vndAmount: '508755',
      appliedRate: '25450.5',
      originalAmount: '19.9900',
    });

    // 0.1 + 0.2 style float trap: 100.005 * 25000 = 2500125 exact
    expect(convertExpenseToWholeVnd('100.0050', 'EUR', '25000')).toEqual({
      vndAmount: '2500125',
      appliedRate: '25000',
      originalAmount: '100.0050',
    });
  });

  it('converts pass-through invoice unit prices cleanly for VND and foreign currencies', () => {
    expect(() => convertExpenseToInvoiceUnitPriceVnd('0.4000', 'VND', undefined)).toThrowError(
      /lớn hơn hoặc bằng 1 đồng/,
    );
    expect(convertExpenseToInvoiceUnitPriceVnd('1500000.2500', 'VND', undefined)).toEqual({
      unitPriceVnd: '1500000',
      appliedRate: null,
    });
    expect(convertExpenseToInvoiceUnitPriceVnd('2500000.5000', 'VND', undefined)).toEqual({
      unitPriceVnd: '2500001',
      appliedRate: null,
    });
    expect(() => convertExpenseToInvoiceUnitPriceVnd('1500000.2500', 'VND', '25000')).toThrowError(
      /không sử dụng tỷ giá quy đổi/,
    );
    expect(() => convertExpenseToInvoiceUnitPriceVnd('50.0000', 'USD', undefined)).toThrowError(
      /bắt buộc nhập tỷ giá quy đổi/,
    );
    expect(convertExpenseToInvoiceUnitPriceVnd('50.2500', 'USD', '25400')).toEqual({
      unitPriceVnd: '1276350',
      appliedRate: '25400',
    });
  });

  it('always preserves the FX audit suffix within 300-char voucher and 500-char invoice descriptions', () => {
    const longTitle = 'A'.repeat(400);
    const voucherDesc = buildVoucherDescription({
      projectName: 'Dự án triển khai hệ thống',
      title: longTitle,
      vendorName: 'AWS Cloud',
      currency: 'USD',
      originalAmount: '125.5000',
      exchangeRate: '25450',
      maxLen: 300,
    });
    expect(Array.from(voucherDesc).length).toBeLessThanOrEqual(300);
    expect(voucherDesc.endsWith('[FX 125.5 USD x 25450]')).toBe(true);

    const emojiTitle = '🚀'.repeat(250);
    const emojiVoucherDesc = buildVoucherDescription({
      projectName: 'Dự án',
      title: emojiTitle,
      vendorName: null,
      currency: 'USD',
      originalAmount: '10.0000',
      exchangeRate: '25000',
      maxLen: 300,
    });
    expect(emojiVoucherDesc.length).toBeLessThanOrEqual(300);
    expect(emojiVoucherDesc.endsWith('[FX 10 USD x 25000]')).toBe(true);
    expect(emojiVoucherDesc.isWellFormed()).toBe(true);

    const invoiceDesc = buildPassthroughLineDescription({
      title: 'B'.repeat(600),
      vendorName: 'Google Cloud',
      incurredOn: '2026-11-15',
      projectName: 'Dự án triển khai',
      currency: 'EUR',
      originalAmount: '80.0000',
      exchangeRate: '27500',
    });
    expect(Array.from(invoiceDesc).length).toBeLessThanOrEqual(500);
    expect(invoiceDesc.endsWith('[FX 80 EUR x 27500]')).toBe(true);
  });
});
