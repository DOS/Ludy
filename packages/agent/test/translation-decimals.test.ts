// SPDX-License-Identifier: AGPL-3.0-only
// A decimal separator a translation dropped or moved (#7176): the figure is ten times off while its digits match, so the digit-run check and the amount check passed it. The rule reads each figure as its
// digits and its decimal position; these tests pin what it refuses (the same digits at another position) and, as much, what it must leave alone (the same value written the other language's way, a
// thousands group, a date, a figure it cannot read).
import { describe, expect, it } from 'vitest';
import { checkSegment } from '../src/member-vy/meeting-translation.ts';
import { canonicalFigure, decimalMoved } from '../src/member-vy/translation-decimals.ts';

describe('the value of a figure as its digits and decimal position', () => {
  it.each([
    ['25', '25'],
    ['007', '7'],
    ['2,5', '2.5'],
    ['2.5', '2.5'],
    ['0,5', '0.5'],
    ['12,50', '12.5'],
    ['5,0', '5'],
    ['1,250', '1250'],
    ['1.250', '1250'],
    ['0,500', '0.5'],
    ['1,2345', '1.2345'],
    ['1.250.000', null],
    ['14.11.2026', null],
  ])('%s is %s', (token, value) => {
    expect(canonicalFigure(token)).toBe(value);
  });
});

describe('a decimal point that moved or was dropped', () => {
  it.each([
    ['percent with the comma lost', 'Giảm giá 2,5 phần trăm cho khách A', 'Discount of 25 percent for customer A'],
    ['points with a leading zero lost', 'Tăng 0,5 điểm so với tháng trước', 'Up 5 points from last month'],
    ['a decimal with a dot', 'Lãi suất 12.5 phần trăm', 'Interest rate 125 percent'],
    ['a figure turned into a decimal', 'Tăng 25 phần trăm so với quý trước', 'Up 2.5 percent from last quarter'],
    ['a decimal written with a trailing zero is still a decimal', 'Còn 5,0 ngày', 'Only 50 days left'],
    ['English into Vietnamese', 'The rate is 3.5 points', 'Lãi suất là 35 điểm'],
  ])('%s', (_why, source, translation) => {
    expect(decimalMoved(source, translation)).toBe(true);
  });
});

describe('what it leaves alone', () => {
  it.each([
    ['the same decimal in the other language', 'Giảm giá 2,5 phần trăm', 'Discount of 2.5 percent'],
    ['the same decimal with a trailing zero', 'Lãi suất 12,5 phần trăm', 'Interest rate 12.50 percent'],
    ['a decimal with a leading zero', 'Tăng 0,5 điểm', 'Up 0.5 points'],
    ['a decimal with a trailing zero written without it', 'Còn 5,0 ngày', 'Only 5 days left'],
    ['a decimal with a trailing zero written the other way', 'Còn 5,0 ngày', 'Only 5.0 days left'],
    ['a thousands group written the other way', 'Giá 1.250 cho một cái', 'Price 1,250 each'],
    ['a thousands run', 'Giá 1.250.000 đồng', 'Price 1,250,000 dong'],
    ['a scaled decimal', 'Doanh thu 1,5 tỷ', 'Revenue 1.5 billion'],
    ['a date', 'Họp ngày 14.11.2026', 'Meeting on 14/11/2026'],
    ['a day and month that the translation writes in words', 'Họp ngày 3.12', 'Meeting on 3 December'],
    ['a decimal and an integer of the same digits, both kept', 'Từ 2,5 đến 25 phần trăm', 'From 2.5 to 25 percent'],
    ['a figure the translation does not write at all', 'Giảm 2,5 phần trăm', 'Down by two and a half percent'],
    ['no figure', 'Chốt giá cũ', 'Keep the old price'],
  ])('%s', (_why, source, translation) => {
    expect(decimalMoved(source, translation)).toBe(false);
  });
});

describe('through checkSegment', () => {
  const seg = (text: string) => ({ key: 'summary', text });

  it('refuses the moved point as INVENTED_NUMBER and keeps none of the text', () => {
    for (const [source, answer, to] of [
      ['Giảm giá 2,5 phần trăm cho khách A', 'Discount of 25 percent for customer A', 'en'],
      ['Tăng 0,5 điểm so với tháng trước', 'Up 5 points from last month', 'en'],
      ['The rate is 3.5 points', 'Lãi suất là 35 điểm', 'vi'],
    ] as const) {
      expect(checkSegment(seg(source), answer, to), source).toEqual({ key: 'summary', text: '', state: 'refused', codes: ['INVENTED_NUMBER'] });
    }
  });

  it('keeps the faithful translation of the same lines, with no mark', () => {
    for (const [source, answer, to] of [
      ['Giảm giá 2,5 phần trăm cho khách A', 'Discount of 2.5 percent for customer A', 'en'],
      ['Tăng 0,5 điểm so với tháng trước', 'Up 0.5 points from last month', 'en'],
      ['The rate is 3.5 points', 'Lãi suất là 3,5 điểm', 'vi'],
      ['Giá 1.250 cho một cái', 'Price 1,250 each', 'en'],
    ] as const) {
      expect(checkSegment(seg(source), answer, to), source).toMatchObject({ state: 'ok', codes: [] });
    }
  });
});
