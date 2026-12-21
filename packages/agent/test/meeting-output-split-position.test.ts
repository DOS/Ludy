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

  it('reads a hotline named anywhere in the source, with a digit, a comma or a full stop between the word and the number, or far from it (as on dev)', () => {
    for (const source of [
      'Hotline của shop là 1900 1000',
      'Tổng đài hỗ trợ của shop: 1800 2000',
      'Số 1900 1000 là hotline của shop',
      'Tổng đài 24/7: 1900 1000',
      'Hotline 24/7 1900 1000',
      'Hotline bên em, 1900 1000',
      'Bên em có tổng đài. Anh gọi 1900 1000 nhé',
      'Số hotline của cửa hàng chúng tôi ở Hà Nội là 1900 1000',
    ]) {
      expect(phonePiecesIn([source]).size, source).toBeGreaterThan(0);
    }
  });

  it('does not lend the currency word of a following amount or date to a hotline', () => {
    for (const source of ['Tổng đài 1900 1000 1.500.000 đ', 'Tổng đài 1900 1000 05/12/2026 đ', 'Hotline 1800 2000 và 2.000.000 đồng']) expect(phonePiecesIn([source]).size, source).toBeGreaterThan(0);
    expect(phonePiecesIn(['Tổng đài 1900 1000 đ']).size).toBe(0);
  });

  it('does not read an amount as a service number when a currency word follows it, whatever the source says', () => {
    for (const source of ['Giao hàng miễn phí, doanh thu 19000000 đồng', 'Giao hàng miễn phí doanh thu 19000000 đồng', 'Hotline hỗ trợ khách hàng đang bận. Doanh thu quý này là 18000000 đồng']) expect(phonePiecesIn([source]).size, source).toBe(0);
    expect(catchUp({ decisions: ['Chốt 190 bộ, giao hàng miễn phí, doanh thu 19000000 đồng'], items: [] }, ['Chốt 190 bộ'])).toEqual(['Chốt 190 bộ']);
  });
});

describe('a currency word is a word: the check looks far enough to see what follows it', () => {
  it('reads a number followed by spaces and a word that only starts like a currency as a number', () => {
    for (const source of ['Gọi 1 090 123 456    đồngx', 'Gọi 1 090 123 456    đồng1', 'Gọi 1 090 123 456 usdt']) expect(phonePiecesIn([source]).has('123'), source).toBe(true);
    expect(phonePiecesIn(['Tổng 1 090 123 456    đồng']).size).toBe(0);
  });
});

describe('many amounts in one source (#9232)', () => {
  const amounts = (n: number, sep: string): string => Array.from({ length: n }, (_, i) => `${i + 1} 050 123 456 đồng`).join(sep);

  it('reads twelve different amounts with a currency word, separated by semicolons, commas or brackets, as no number', () => {
    for (const sep of ['; ', ', ', ' (ok) ', ' / ']) {
      for (const n of [3, 8, 9, 12, 40]) expect(phonePiecesIn([amounts(n, sep)]).size, `${n} amounts, "${sep}"`).toBe(0);
    }
  });

  it('keeps the number that stands between many amounts, and the same run once as a number and once as an amount', () => {
    const middle = `${amounts(10, '; ')}; Phòng 12 0901 234 567; ${amounts(10, '; ')}`;
    expect(phonePiecesIn([middle]).has('0901234567')).toBe(true);
    const twice = `${amounts(9, '; ')}; gọi 3 090 123 456; tổng 3 090 123 456 đồng`;
    expect(phonePiecesIn([twice]).has('090123456')).toBe(true);
  });

  it('keeps a hotline next to each of many amounts, and drops an amount that looks like a hotline', () => {
    const hot = Array.from({ length: 12 }, (_, i) => `Tổng đài 1900 ${6000 + i}, ${i + 1} 050 123 456 đồng`).join('; ');
    expect(phonePiecesIn([hot]).has('19006005')).toBe(true);
    const sums = Array.from({ length: 12 }, (_, i) => `doanh thu 1900 ${1000 + i * 1000} đồng`).join('; ');
    expect(phonePiecesIn([`Giao hàng miễn phí; ${sums}`]).has('19001000')).toBe(false);
  });

  it('stays linear with a thousand amounts', () => {
    const started = Date.now();
    phonePiecesIn([amounts(2000, '; ')]);
    expect(Date.now() - started).toBeLessThan(800);
  });
});

describe('the work is linear in the text', () => {
  it('takes a 60 KB source of runs the reading changes (a figure, a slash, a bracket or a letter O next to them) in a moment', () => {
    for (const unit of ['5/6x ', 'O5x ', '(5)6x ', '5/6 x ', '1 050 123 456 1.500.000 đ ', '1 000 00 x 1 000 000 x ']) {
      const source = unit.repeat(Math.ceil(60_000 / unit.length));
      const started = Date.now();
      phonePiecesIn([source]);
      expect(Date.now() - started, unit).toBeLessThan(800);
    }
  });

  it('takes a source of a few large runs that start like an amount and then many amounts in a moment', () => {
    const large = `${Array.from({ length: 3000 }, () => '000').join(' ')} x `;
    const source = `${Array.from({ length: 8 }, () => `1 000 000 ${large}`).join('')}${'1 000 000 x '.repeat(5000)}`;
    const started = Date.now();
    phonePiecesIn([source]);
    expect(Date.now() - started).toBeLessThan(800);
  });
});
