// SPDX-License-Identifier: AGPL-3.0-only
// What the Codex review of #9163 left (#9168): the currency word of an amount belongs to the run it follows (not to every run with the same digits in the source), and the word that makes a number a service number
// must stand next to it (not anywhere in the source). Tests of the helpers and of catch-up.
import { describe, expect, it } from 'vitest';
import { checkCatchUp } from '../src/member-vy/meeting-catch-up.ts';
import { phonePiecesIn, repeatsContactDigits } from '../src/member-vy/meeting-grounding.ts';

const catchUp = (input: Parameters<typeof checkCatchUp>[1], texts: string[]) =>
  checkCatchUp(JSON.stringify({ lines: texts.map((text) => ({ text, cite: { kind: 'decision', index: 1 } })) }), input).lines.map((line) => line.text);

describe('the currency word belongs to the run it follows', () => {
  it('reads the same digits as a number where no currency follows them, and as an amount where it does, in either order', () => {
    for (const source of ['Phòng 3 090 123 456; tổng 3 090 123 456 đồng', 'Tổng 3 090 123 456 đồng; phòng 3 090 123 456', 'Tổng 3 090 123 456 đ, gọi 3 090 123 456 nhé']) {
      expect(phonePiecesIn([source]).has('123'), source).toBe(true);
    }
    for (const source of ['Tổng 3 090 123 456 đồng', 'Giá 3 090 123 456 đồng và 3 090 123 456 đ', 'Tổng 1 050 123 456 vnd, thuế 1 050 123 456 vnd']) expect(phonePiecesIn([source]).size, source).toBe(0);
  });

  it('keeps the number of the first run when the same run is an amount later: the split lines of it are held', () => {
    const input = { decisions: ['Phòng 3 090 123 456; tổng 3 090 123 456 đồng, chốt 20 bộ'], items: [] };
    expect(repeatsContactDigits('nhớ 123', phonePiecesIn(input.decisions))).toBe(true);
    expect(catchUp(input, ['Gọi phòng 3 09', 'nhớ 0123 456', 'Chốt 20 bộ']).includes('Chốt 20 bộ')).toBe(true);
  });
});

describe('the amounts of the source are matched to the runs of the reading by content', () => {
  it('does not give a number the currency of a later amount when a neighbour was blanked next to it', () => {
    // The first run is merged with the figure of a dotted amount in the source, which the reading blanks: it is a number, and the identical run later is the amount.
    for (const source of ['Gọi 3 090 123 456 1.500.000 đ và tổng 3 090 123 456 đồng', 'Gọi 3 090 123 456 05/12/2026; tổng 3 090 123 456 đồng']) expect(phonePiecesIn([source]).has('123'), source).toBe(true);
    expect(phonePiecesIn(['Tổng 1.500.000 đ và 3 090 123 456 đồng']).size).toBe(0);
  });
});

describe('the word that makes a number a service number stands next to it', () => {
  it('reads a service number with its word just before or just after it', () => {
    for (const source of ['Tổng đài 1900 1000 làm việc 24/7', 'Hotline: 1800 2000', 'Gọi miễn phí 1800 2000', 'CSKH 1900 3000', '1900 1000 (hotline)', 'Đường dây nóng 18001000']) {
      expect(phonePiecesIn([source]).size, source).toBeGreaterThan(0);
    }
  });

  it('reads a hotline written with words between the word and the number, in the same clause', () => {
    for (const source of ['Hotline của shop là 1900 1000', 'Tổng đài hỗ trợ của shop: 1800 2000', 'Số 1900 1000 là hotline của shop']) expect(phonePiecesIn([source]).size, source).toBeGreaterThan(0);
  });

  it('does not read an amount as a service number because a word is somewhere else in the source', () => {
    for (const source of ['Giao hàng miễn phí, doanh thu 19000000 đồng', 'Giao hàng miễn phí doanh thu 19000000 đồng', 'Hotline hỗ trợ khách hàng đang bận. Doanh thu quý này là 18000000 đồng']) expect(phonePiecesIn([source]).size, source).toBe(0);
    expect(catchUp({ decisions: ['Chốt 190 bộ, giao hàng miễn phí, doanh thu 19000000 đồng'], items: [] }, ['Chốt 190 bộ'])).toEqual(['Chốt 190 bộ']);
  });
});
