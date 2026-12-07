// SPDX-License-Identifier: AGPL-3.0-only
// The amounts of a translation against its original (#7153, the meetings translate audit): the digit-run check lets "2 triệu" become "2 billion" and "500.000 đồng" become "500,000 USD", because the digits match.
// Pure code compares the value (scale words applied), the currency and a lost scale; the segment is then refused as an invented number, with the same fixed code. Bilingual fixtures, and the sums that must stay.
import { describe, expect, it } from 'vitest';
import { checkSegment } from '../src/member-vy/meeting-translation.ts';
import { amountsDisagree, parseAmountNumber } from '../src/member-vy/translation-amounts.ts';

const seg = (text: string) => ({ key: 'summary', text });

describe('parseAmountNumber', () => {
  it.each([
    ['1,5', '1.5'],
    ['1.5', '1.5'],
    ['500.000', '500000'],
    ['1.500.000', '1500000'],
    ['1,500,000', '1500000'],
    ['1.250,50', '1250.5'],
    ['1,250.50', '1250.5'],
    ['0.500', '0.5'],
    ['12.345', '12345'],
    ['12,34', '12.34'],
    ['1234,5', '1234.5'],
    ['7', '7'],
  ])('reads %s as %s', (raw, value) => {
    expect(parseAmountNumber(raw)?.toString()).toBe(value);
  });

  it('refuses what is not one number: a version, an address, a very long run', () => {
    expect(parseAmountNumber('1.2.3')).toBeNull();
    expect(parseAmountNumber('192.168.1.1')).toBeNull();
    expect(parseAmountNumber('1.'.repeat(30) + '1')).toBeNull();
  });
});

describe('amountsDisagree', () => {
  it.each([
    ['a scale word that grew (vi to en)', 'Chốt giá 2 triệu', 'Price agreed at 2 billion'],
    ['a decimal comma read as a digit (vi to en)', 'Chốt giá 1,5 tỷ', 'Price agreed at 15 billion'],
    ['dong written as dollars', '500.000 đồng', '500,000 USD'],
    ['a scale that was lost', 'Giá 2 triệu', 'Price: 2'],
    ['a compound sum written with the wrong scale for its second part', 'Tổng 3 tỷ 500 triệu', 'Total 3 billion 500 thousand'],
    ['a scale word that grew (en to vi)', 'The price is 2 million', 'Giá là 2 tỷ'],
    ['dollars read as a billion dong (en to vi)', 'about $1.5 million', 'khoảng 1,5 tỷ đô'],
    ['thousand written as million', 'Giá 500 nghìn', 'Price 500 million'],
    ['a currency added to a bare sum, other than dong', 'Giá 500', 'Price $500'],
    ['a scale that grew in Chinese (万 is 10 thousand, 亿 is 100 million)', 'Chốt 2 triệu', '价格定为2亿'],
    ['a named dollar sum written as dong', '500 USD', '500 VND'],
    ['an abbreviated thousand written as a million', 'Gói 500k mỗi tháng', 'Plan of 500 million per month'],
    ['dollars where the original had spaced thousands of dong', 'Thu 2 000 000 đồng', 'Collect 2,000,000 USD'],
  ])('finds %s', (_name, source, translation) => {
    expect(amountsDisagree(source, translation)).toBe(true);
  });

  it.each([
    ['one and a half billion with a decimal point', 'Chốt giá 1,5 tỷ', 'Price agreed at 1.5 billion'],
    ['dong named in the translation of a bare scaled sum', 'Chốt giá 2 triệu', 'Price agreed at 2 million VND'],
    ['the full figure of a scaled sum', 'Giá 2 triệu đồng', 'Price: 2,000,000 dong'],
    ['the same figure with other separators and VND', '500.000 đồng', '500,000 VND'],
    ['an abbreviated thousand kept', 'Gói 500k mỗi tháng', 'Plan of 500k per month'],
    ['an abbreviated thousand written out', 'Gói 500k mỗi tháng', 'Plan of 500,000 per month'],
    ['a compound sum as one figure', 'Tổng 3 tỷ 500 triệu', 'Total 3.5 billion'],
    ['a compound sum part by part', 'Tổng 3 tỷ 500 triệu', 'Total 3 billion 500 million'],
    ['a scaled sum into Vietnamese', 'The price is 2 million', 'Giá là 2 triệu'],
    ['dollars into Vietnamese', 'about $1.5 million', 'khoảng 1,5 triệu đô'],
    ['quantities and a unit sum', 'Thuê 3 thùng, mỗi thùng 2 triệu', 'Rent 3 boxes at 2 million each'],
    ['figures that are no amount (a percent, metres)', 'Giảm 20% và giao 5m', '20% off and delivery of 5m'],
    ['a bare sum kept bare', 'Giá 500', 'Price 500'],
    ['a date', 'Họp ngày 14/11', 'Meeting on November 14'],
    ['a scale in Chinese (200万 is 2 million)', 'Chốt giá 2 triệu', '价格定为200万'],
    ['the same figure in words in the translation (nothing to read)', 'Giá 2 triệu', 'The price is two million'],
    ['a decomposed Vietnamese word', 'Giá 2 triệu', 'Price 2 million'],
    ['hundreds of people', 'Có 5 trăm người', 'There were 500 people'],
    ['a year and a quarter', 'Quý 3 năm 2026', 'Q3 of 2026'],
    ['spaces as thousands separators', 'Thu 2 000 000 đồng', 'Collect 2,000,000 VND'],
    ['an attached dong sign and dots', 'Thu 1.500.000đ', 'Collect 1,500,000 VND'],
    ['an abbreviated million', 'Thuê 2tr một tháng', 'Rent of 2 million a month'],
  ])('keeps %s', (_name, source, translation) => {
    expect(amountsDisagree(source, translation)).toBe(false);
  });
});

describe('checkSegment refuses a changed sum with the code of an invented number', () => {
  it.each([
    ['Chốt giá 2 triệu', 'Price agreed at 2 billion'],
    ['Chốt giá 1,5 tỷ', 'Price agreed at 15 billion'],
    ['Thu 500.000 đồng', 'Collect 500,000 USD'],
    ['Tổng 3 tỷ 500 triệu', 'Total 3 billion 500 thousand'],
    ['The price is 2 million', 'Giá là 2 tỷ'],
  ])('%s -> %s', (source, translation) => {
    expect(checkSegment(seg(source), translation)).toEqual({ key: 'summary', text: '', state: 'refused', codes: ['INVENTED_NUMBER'] });
  });

  it('keeps a faithful translation of the same sums', () => {
    for (const [source, translation] of [
      ['Chốt giá 2 triệu', 'Price agreed at 2 million'],
      ['Chốt giá 1,5 tỷ', 'Price agreed at 1.5 billion'],
      ['Thu 500.000 đồng', 'Collect 500,000 dong'],
      ['The price is 2 million', 'Giá là 2 triệu'],
    ] as const) {
      expect(checkSegment(seg(source), translation).state, `${source} -> ${translation}`).not.toBe('refused');
    }
  });
});
