// SPDX-License-Identifier: AGPL-3.0-only
// The amounts of a translation against its original (#7153, the meetings translate audit): the digit-run check lets "2 triệu" become "2 billion" and "500.000 đồng" become "500,000 USD", because the digits match.
// Pure code compares the value (scale words applied), the currency and a lost scale; the segment is then refused as an invented number, with the same fixed code. Bilingual fixtures, and the sums that must stay.
import { describe, expect, it } from 'vitest';
import { checkSegment } from '../src/member-vy/meeting-translation.ts';
import { amountsDisagree, parseAmountNumber, swappedAmountGuard } from '../src/member-vy/translation-amounts.ts';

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
    ['dong written as US dollars', '500.000 đồng', '500,000 US dollars'],
    ['a full-width Chinese scale that grew', 'Chốt 2 triệu', '价格定为２亿'],
    ['a range whose scale grew', 'Từ 2 triệu đến 3 triệu', 'From 2 to 3 billion'],
    ['a lost scale beside a plain quantity', 'Giá 2 triệu', 'Price 2 for 3 people'],
    ['a decimal tail that does not match', 'Giá 1 triệu 2', 'Price 1.5 million'],
    // The gaps of #7172.
    ['yen written as dollars (vi to en)', 'Giá 5.000 yên', 'Price 5,000 USD'],
    ['the yen sign written as dollars (en to vi)', 'Price ¥5,000', 'Giá 5.000 đô'],
    ['yuan written as yen', 'Giá 200 nhân dân tệ', 'Price 200 yen'],
    ['won written as dong', '₩50,000', 'Phí 50.000 đồng'],
    ['a glued capital M that grew (vi to en)', 'Doanh thu 2M', 'Revenue 2 billion'],
    ['a glued capital B with a decimal read as a digit', 'Vốn 1.5B', 'Capital 15 billion'],
    // "1,250 tỷ" keeps today's reading (1,250 tỷ is 1250 tỷ): the other reading is not accepted, because accepting both would let a swap of a thousand pass.
    ['"1,250 tỷ" written as 1.25 billion keeps today\'s result', 'Chốt giá 1,250 tỷ', 'Price agreed at 1.25 billion'],
    ['"1,250 tỷ" written as another sum', 'Chốt giá 1,250 tỷ', 'Price 12 billion'],
    ['a currency the original never names, away from or next to the number', 'Giá là 2 triệu, thanh toán chuyển khoản', 'The price is 2 million dollars'],
    ['the only currency of the original, named away from its number, swapped for dong', 'Giá là 2 triệu, thanh toán bằng đô la', 'The price is 2 million VND'],
    ['the yen sign written as dollars', 'Giá ¥200 mỗi tháng', 'Price 200 USD per month'],
    ['a word that is only the dong, written as dollars (the only currency word of the original is "đồng ý")', 'Cả nhóm đồng ý, giá 2 triệu', 'The group agrees, price 2 million dollars'],
    ['a currency word that may be the unit of either of two numbers pairs with neither (the exchange rate, not the fee)', 'Tỷ giá đô la hôm nay 25.000; phí 2 triệu', 'Exchange rate today 25,000; fee 2 million dollars'],
    ['another number beside the amount: the pairing is unknown and today\'s result stays', 'Giá là 2 triệu cho 3 tháng, thanh toán bằng đô la', 'The price is 2 million dollars for 3 months'],
    ['two currencies named and an unpaired amount keeps today\'s result', 'Giá là 2 triệu, thanh toán bằng đô la hoặc euro', 'The price is 2 million dollars'],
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
    ['a range with the scale on the last number (vi to en)', 'Từ 2 triệu đến 3 triệu', 'From 2 to 3 million'],
    ['a range with a dash', 'Khoảng 2-3 triệu', 'Between 2 million and 3 million'],
    ['a range with the scale only at the end (vi to en)', 'Khoảng 2 đến 3 triệu', '2 million to 3 million'],
    ['a range into Vietnamese', 'Between 2 and 3 million', 'Từ 2 triệu đến 3 triệu'],
    ['a range of thousands', 'Giá 500 - 700k', 'Price 500k-700k'],
    ['a trailing decimal of a million', 'Giá 1 triệu 2', 'Price 1.2 million'],
    ['a trailing decimal written attached', 'Giá 2tr5', 'Price 2.5 million'],
    ['a trailing decimal of a billion', 'Giá 1tỷ2', 'Price 1.2 billion'],
    ['a spaced abbreviation', 'Lương 15 tr một tháng', 'Salary of 15 million a month'],
    ['a spaced abbreviation of a billion', 'Doanh thu 1,2 tỷ', 'Revenue 1.2 bn'],
    ['cities, not dollars', 'Xây 3 đô thị mới', 'Build 3 new cities'],
    ['co-founders, not dong', 'Có 2 đồng sáng lập, góp 500 USD', 'There are 2 co-founders, contributing 500 USD'],
    ['billionaires, not a scale', 'Có 3 tỷ phú', 'There are 3 billionaires'],
    ['symptoms, not a scale', 'Có 5 triệu chứng', 'Five symptoms: 5 listed'],
    ['a plain quantity next to a scaled sum', 'Thuê ba tháng, mỗi tháng 3 triệu', 'Rent for 3 months at 3 million a month'],
    ['spaces as thousands separators', 'Thu 2 000 000 đồng', 'Collect 2,000,000 VND'],
    ['an attached dong sign and dots', 'Thu 1.500.000đ', 'Collect 1,500,000 VND'],
    ['an abbreviated million', 'Thuê 2tr một tháng', 'Rent of 2 million a month'],
    // The gaps of #7172, and what each new token must not catch.
    ['yen kept (vi to en)', 'Giá 5.000 yên', 'Price 5,000 yen'],
    ['the won sign kept', '₩50,000', '50,000 KRW'],
    ['yuan kept', 'Giá 200 nhân dân tệ', 'Price 200 yuan'],
    ['a glued capital M kept', 'Doanh thu 2M', 'Revenue 2 million'],
    ['a glued capital B kept', 'Vốn 1.5B', 'Capital 1.5 billion'],
    ['the yen sign for a yuan sum, spelled out', 'Giá ¥200 mỗi tháng', 'Price 200 yuan per month'],
    ['a yuan sum written with the sign', 'Giá 200 nhân dân tệ', 'Price ¥200'],
    ['a code with a capital B after a digit that follows a letter (B2B), no amount', 'Khách B2B, giá 2 triệu', 'B2B client, price 2 million'],
    ['"yên tâm" (be reassured) is no currency: dong may still be added to the bare sum', 'Anh yên tâm, giá 2 triệu một tháng', 'Rest assured, 2 million VND a month'],
    ['"thủ đô" (capital) is no currency: dong may still be added to the bare sum', 'Thủ đô, giá 2 triệu', 'The capital, price 2 million VND'],
    ['a file size and a length, which are no amount', 'Tệp 5MB, cao 5m', 'A 5MB file, 5m tall'],
    ['a length written out', 'Cao 5m', 'Height of 5 metres'],
    ['"1,250 tỷ" as grouped digits, today\'s reading', 'Chốt giá 1,250 tỷ', 'Price 1,250 billion'],
    ['the only currency of the original, named away from its number', 'Giá là 2 triệu, thanh toán bằng đô la', 'The price is 2 million dollars, payable in dollars'],
    ['the same, with the currency word next to the number', 'Giá là 2 triệu, thanh toán bằng đô la', 'The price is 2 million dollars'],
    ['a verb that is no currency (won) and a company that is no scale', 'We won 3 contracts for the công ty', 'Chúng tôi thắng 3 hợp đồng cho công ty'],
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


describe('amountsDisagree on long input', () => {
  it('stays fast on a long gap between two scaled numbers and on many numbers', () => {
    const started = performance.now();
    expect(amountsDisagree('1 triệu' + ' '.repeat(60_000) + 'x 2 nghìn', '1 million' + ' '.repeat(60_000) + 'x 2 thousand')).toBe(false);
    expect(amountsDisagree('1 '.repeat(30_000), '1 '.repeat(30_000))).toBe(false);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

describe('swappedAmountGuard (#7178): one source against many lines', () => {
  const guard = swappedAmountGuard('Gói của khách là 2 triệu đồng một tháng, phí cài đặt 500.000 đồng.');
  it('says yes for a line that keeps the digits of an amount of the source but changes its scale or currency', () => {
    expect(guard('Gói của khách là 2 tỷ đồng một tháng.')).toBe(true);
    expect(guard('Gói của khách là 2 triệu đô một tháng.')).toBe(true);
    expect(guard('Gói của khách là 2 nghìn đồng một tháng.')).toBe(true);
  });
  it('says no for the amounts of the source, however they are written, and for a line with no amount or none that shares the source\'s digits', () => {
    expect(guard('Gói của khách là 2 triệu đồng một tháng.')).toBe(false);
    expect(guard('Gói của khách là 2tr đồng một tháng, phí cài đặt 500k.')).toBe(false);
    expect(guard('Phí cài đặt 500.000 đồng.')).toBe(false);
    expect(guard('Họp lại vào thứ sáu.')).toBe(false);
    expect(guard('Gói 7 tỷ.')).toBe(false);
  });
  it('is silent when the source writes no amount it can read: spoken, slang or no scale', () => {
    expect(swappedAmountGuard('Gói của khách là hai triệu đồng một tháng.')('Gói của khách là 2 tỷ đồng một tháng.')).toBe(false);
    expect(swappedAmountGuard('Gói của khách là 2 củ một tháng.')('Gói của khách là 2 tỷ một tháng.')).toBe(false);
    expect(swappedAmountGuard('Họp 3 lần.')('Họp 3 tỷ lần.')).toBe(false);
  });
});
