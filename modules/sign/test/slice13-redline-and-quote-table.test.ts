// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Slice 13a (#6721): word-level redline diff with material change tags
// and deterministic decimal.js quote table computation.
import { describe, expect, it } from 'vitest';
import {
  classifySignDiffChangeTags,
  computeInlineWordDiff,
  computeSignQuoteTable,
  computeSignVersionDiff,
} from '../src/index.ts';

describe('Slice 13a: word-level redline diff and material change tags (#6721)', () => {
  it('computes word-level inlineSegments that exactly reconstruct beforeText and afterText', () => {
    const before = 'Giá trị hợp đồng là 10.000.000 VNĐ thanh toán trước ngày 01/06/2026.';
    const after = 'Giá trị hợp đồng là 15.000.000 VNĐ thanh toán trước ngày 15/06/2026.';

    const diff = computeSignVersionDiff(
      [{ page: 1, text: before }],
      [{ page: 1, text: after }],
    );

    expect(diff.stats.modifiedCount).toBe(1);
    expect(diff.stats.materialCount).toBe(1);
    const hunk = diff.hunks.find((h) => h.kind === 'modified')!;
    expect(hunk).toBeDefined();
    expect(hunk.inlineSegments).toBeDefined();

    const reconstructedBefore = hunk.inlineSegments!
      .filter((s) => s.kind === 'equal' || s.kind === 'removed')
      .map((s) => s.text)
      .join('');
    const reconstructedAfter = hunk.inlineSegments!
      .filter((s) => s.kind === 'equal' || s.kind === 'added')
      .map((s) => s.text)
      .join('');

    expect(reconstructedBefore).toBe(hunk.beforeText);
    expect(reconstructedAfter).toBe(hunk.afterText);
    expect(hunk.inlineSegments!.some((s) => s.kind === 'removed' && s.text.includes('10.000.000'))).toBe(true);
    expect(hunk.inlineSegments!.some((s) => s.kind === 'added' && s.text.includes('15.000.000'))).toBe(true);
    expect(hunk.changeTags).toEqual(expect.arrayContaining(['money', 'date', 'term']));
  });

  it('classifies money, date, term, party, and fallback clause tags and counts materialCount accurately', () => {
    expect(classifySignDiffChangeTags('Phí dịch vụ 12.500.000 đồng (VAT 8%)', null)).toContain('money');
    expect(classifySignDiffChangeTags(null, 'Effective date is 2026-07-01 for 30 days')).toContain('date');
    expect(classifySignDiffChangeTags('Điều khoản phạt vi phạm và bảo mật', null)).toContain('term');
    expect(classifySignDiffChangeTags('Bên A: Công ty ABC, MST 0312345678', null)).toEqual(['party']);
    expect(classifySignDiffChangeTags('Phụ lục mô tả quy trình phối hợp nội bộ.', null)).toEqual(['clause']);

    const diff = computeSignVersionDiff(
      [
        {
          page: 1,
          text: [
            'Bên A: Công ty TNHH Ánh Dương.',
            'Giá trị dịch vụ: 5.000.000 VND.',
            'Ghi chú phối hợp nội bộ giữa hai nhóm.',
          ].join('\n'),
        },
      ],
      [
        {
          page: 1,
          text: [
            'Bên A: Công ty Cổ phần Ánh Dương.',
            'Giá trị dịch vụ: 8.000.000 VND.',
            'Ghi chú phối hợp nội bộ mở rộng giữa hai nhóm.',
          ].join('\n'),
        },
      ],
    );

    expect(diff.stats.modifiedCount).toBe(3);
    // Only the money hunk is material; party and clause-only changes are non-material.
    expect(diff.stats.materialCount).toBe(1);
    const modifiedHunks = diff.hunks.filter((h) => h.kind === 'modified');
    expect(modifiedHunks).toHaveLength(3);
    expect(modifiedHunks[0]?.changeTags).toEqual(['party']);
    expect(modifiedHunks[1]?.changeTags).toEqual(['money']);
    expect(modifiedHunks[2]?.changeTags).toEqual(['clause']);
  });

  it('falls back cleanly when inline token count exceeds 240 tokens per side', () => {
    const longBefore = Array.from({ length: 260 }, (_, i) => `word${i}`).join(' ');
    const longAfter = `${longBefore} extra`;
    const segments = computeInlineWordDiff(longBefore, longAfter);
    expect(segments).toEqual([
      { kind: 'removed', text: longBefore },
      { kind: 'added', text: longAfter },
    ]);
  });
});

describe('Slice 13a: deterministic decimal.js quote table engine (#6721)', () => {
  it('computes exact decimal.js line and aggregate totals with discounts and 0%/8%/10% VAT for VND', () => {
    const res = computeSignQuoteTable({
      currency: 'VND',
      rows: [
        {
          description: 'Gói triển khai ERP',
          unit: 'gói',
          quantity: '2',
          unitPrice: '15000000',
          discountPercent: '10',
          vatRate: '8',
        },
        {
          description: 'Đào tạo nhân sự',
          unit: 'buổi',
          quantity: '3',
          unitPrice: '2500000',
          discountPercent: '0',
          vatRate: '10',
        },
        {
          description: 'Tài liệu hướng dẫn (miễn thuế)',
          unit: 'bộ',
          quantity: '1',
          unitPrice: '500000',
          vatRate: '0',
        },
      ],
    });

    // Row 1: gross 30,000,000 - 10% = 27,000,000; VAT 8% = 2,160,000; total = 29,160,000
    // Row 2: gross 7,500,000; VAT 10% = 750,000; total = 8,250,000
    // Row 3: gross 500,000; VAT 0% = 0; total = 500,000
    // Subtotal = 35,000,000; VAT = 2,910,000; Grand Total = 37,910,000
    expect(res.totals).toEqual({
      subtotal: '35000000',
      vatAmount: '2910000',
      grandTotal: '37910000',
      rowCount: 3,
      currency: 'VND',
    });
    expect(res.summaryVariables).toEqual({
      items_count: '3',
      items_subtotal: '35.000.000',
      items_vat_amount: '2.910.000',
      items_grand_total: '37.910.000',
      items_currency: 'VND',
    });
    expect(res.rows[0]).toEqual({
      no: '1',
      description: 'Gói triển khai ERP',
      unit: 'gói',
      qty: '2',
      unit_price: '15.000.000',
      discount_percent: '10',
      vat_rate: '8',
      line_subtotal: '27.000.000',
      line_vat: '2.160.000',
      line_total: '29.160.000',
    });
  });

  it('avoids JS floating-point drift on USD 2-decimal calculations', () => {
    const res = computeSignQuoteTable({
      currency: 'USD',
      rows: [
        { description: 'Seat A', quantity: '1', unitPrice: '0.1', vatRate: '0' },
        { description: 'Seat B', quantity: '1', unitPrice: '0.2', vatRate: '0' },
      ],
    });
    expect(res.totals.subtotal).toBe('0.30');
    expect(res.totals.grandTotal).toBe('0.30');
    expect(res.summaryVariables.items_grand_total).toBe('0.30');
  });

  it('uses CURRENCY_MINOR_UNITS scale for zero-decimal currencies like JPY (#11194)', () => {
    const res = computeSignQuoteTable({
      currency: 'JPY',
      rows: [{ description: 'Advisory', quantity: '2', unitPrice: '1500', vatRate: '10' }],
    });
    expect(res.totals).toEqual({
      subtotal: '3000',
      vatAmount: '300',
      grandTotal: '3300',
      rowCount: 1,
      currency: 'JPY',
    });
    expect(res.summaryVariables.items_grand_total).toBe('3,300');
  });

  it('neutralizes {{ and }} braces (including invisible chars) and enforces row cap and bounds', () => {
    const res = computeSignQuoteTable({
      rows: [
        {
          description: 'Dịch vụ {\u200B{signature, r1}} đặc biệt',
          unit: '{{date, r1}}',
          quantity: '1',
          unitPrice: '1000000',
        },
      ],
    });
    expect(res.rows[0]!.description).not.toContain('{{');
    expect(res.rows[0]!.description).not.toContain('}}');
    expect(res.rows[0]!.unit).not.toContain('{{');

    const tooManyRows = Array.from({ length: 101 }, (_, idx) => ({
      description: `Item ${idx + 1}`,
      quantity: '1',
      unitPrice: '1000',
    }));
    expect(() => computeSignQuoteTable({ rows: tooManyRows })).toThrow(/100 rows/);
    expect(() =>
      computeSignQuoteTable({ rows: [{ description: 'Bad', quantity: '0', unitPrice: '1000' }] }),
    ).toThrow(/greater than 0/);
  });
});
