// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for pure ND123 purchase discount & return adjustment classifier (Wave 68d, Refs #8068).
import { describe, expect, it } from 'vitest';
import {
  buildRecommendedAdjustmentActionVi,
  classifyInvoiceAdjustment,
} from '../src/domain/invoice-adjustment-draft.ts';

describe('classifyInvoiceAdjustment (Wave 68d)', () => {
  it('classifies replacement invoices from relatedKind', () => {
    const res = classifyInvoiceAdjustment({
      relatedKind: 'replacement',
      tradeDiscountLineCount: 0,
      subtotal: '1000000',
      vatAmount: '100000',
      total: '1100000',
      lineDescriptions: ['Dich vu'],
    });
    expect(res.kind).toBe('replacement');
    expect(res.netSubtotal).toBe('1000000');
    expect(res.netVat).toBe('100000');
    expect(res.netTotal).toBe('1100000');
    expect(res.recommendedActionVi).toContain('thay thế');
    expect(res.recommendedActionVi).toContain('duyệt');
  });

  it('classifies trade_discount when tradeDiscountLineCount > 0', () => {
    const res = classifyInvoiceAdjustment({
      relatedKind: null,
      tradeDiscountLineCount: 2,
      subtotal: '900000',
      vatAmount: '90000',
      total: '990000',
      lineDescriptions: ['Hang hoa', 'Chiết khấu thương mại'],
    });
    expect(res.kind).toBe('trade_discount');
    expect(res.recommendedActionVi).toContain('chiết khấu thương mại');
  });

  it('classifies return_decrease on adjustment invoice with Vietnamese return keyword', () => {
    const res = classifyInvoiceAdjustment({
      relatedKind: 'adjustment',
      tradeDiscountLineCount: 0,
      subtotal: '-500000',
      vatAmount: '-50000',
      total: '-550000',
      lineDescriptions: ['Hàng trả lại do lỗi kỹ thuật'],
    });
    expect(res.kind).toBe('return_decrease');
    expect(res.netTotal).toBe('-550000');
    expect(res.recommendedActionVi).toContain('trả lại hàng mua');
  });

  it('classifies adjustment_decrease on negative adjustment without return/discount keyword', () => {
    const res = classifyInvoiceAdjustment({
      relatedKind: 'adjustment',
      tradeDiscountLineCount: 0,
      subtotal: '-200000',
      vatAmount: '-20000',
      total: '-220000',
      lineDescriptions: ['Điều chỉnh đơn giá sản phẩm A'],
    });
    expect(res.kind).toBe('adjustment_decrease');
    expect(res.recommendedActionVi).toContain('điều chỉnh giảm');
  });

  it('classifies adjustment_increase on positive adjustment', () => {
    const res = classifyInvoiceAdjustment({
      relatedKind: 'adjustment',
      tradeDiscountLineCount: 0,
      subtotal: '300000',
      vatAmount: '30000',
      total: '330000',
      lineDescriptions: ['Điều chỉnh tăng số lượng'],
    });
    expect(res.kind).toBe('adjustment_increase');
    expect(res.recommendedActionVi).toContain('điều chỉnh tăng');
  });

  it('classifies standard invoice when no related invoice, no discount line, and non-negative totals', () => {
    const res = classifyInvoiceAdjustment({
      relatedKind: null,
      tradeDiscountLineCount: 0,
      subtotal: '1500000',
      vatAmount: '150000',
      total: '1650000',
      lineDescriptions: ['Vật tư văn phòng'],
    });
    expect(res.kind).toBe('standard');
    expect(res.netTotal).toBe('1650000');
  });

  it('computes netTotal via decimal.js without floating-point drift when total is omitted', () => {
    const res = classifyInvoiceAdjustment({
      relatedKind: 'adjustment',
      subtotal: '-1000000.10',
      vatAmount: '-100000.20',
      total: '',
      lineDescriptions: ['Giảm giá hàng mua'],
    });
    expect(res.kind).toBe('trade_discount');
    expect(res.netSubtotal).toBe('-1000000.1');
    expect(res.netVat).toBe('-100000.2');
    expect(res.netTotal).toBe('-1100000.3');
  });

  it('normalizes negative zero to 0 and keeps Vietnamese copy free of em/en dashes', () => {
    const res = classifyInvoiceAdjustment({
      relatedKind: null,
      subtotal: '-0',
      vatAmount: '0',
      total: '-0.00',
    });
    expect(res.netSubtotal).toBe('0');
    expect(res.netVat).toBe('0');
    expect(res.netTotal).toBe('0');

    for (const kind of [
      'trade_discount',
      'return_decrease',
      'adjustment_decrease',
      'adjustment_increase',
      'replacement',
      'standard',
    ] as const) {
      for (const status of [undefined, 'matched', 'ambiguous', 'not_found'] as const) {
        const msg = buildRecommendedAdjustmentActionVi(kind, status);
        expect(msg).not.toMatch(/[\u2014\u2013]/);
      }
    }
  });
});
