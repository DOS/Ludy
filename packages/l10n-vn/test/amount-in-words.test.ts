// SPDX-License-Identifier: AGPL-3.0-only
// An amount of dong read in Vietnamese words for the voucher's "viết bằng chữ" line (#6814): the usual written reading of an amount, and an explicit refusal (null) of what has no reading.
import { describe, expect, it } from 'vitest';
import { AMOUNT_IN_WORDS_MAX_DIGITS, amountInWords, dongInWords } from '../src/amount-in-words.ts';

const READ: Array<[string, string]> = [
  ['0', 'không'],
  ['1', 'một'],
  ['4', 'bốn'],
  ['5', 'năm'],
  ['10', 'mười'],
  ['11', 'mười một'],
  ['14', 'mười bốn'],
  ['15', 'mười lăm'],
  ['20', 'hai mươi'],
  ['21', 'hai mươi mốt'],
  ['24', 'hai mươi tư'],
  ['25', 'hai mươi lăm'],
  ['34', 'ba mươi tư'],
  ['35', 'ba mươi lăm'],
  ['99', 'chín mươi chín'],
  ['100', 'một trăm'],
  ['101', 'một trăm linh một'],
  ['104', 'một trăm linh bốn'],
  ['105', 'một trăm linh năm'],
  ['110', 'một trăm mười'],
  ['115', 'một trăm mười lăm'],
  ['121', 'một trăm hai mươi mốt'],
  ['124', 'một trăm hai mươi tư'],
  ['205', 'hai trăm linh năm'],
  ['999', 'chín trăm chín mươi chín'],
  ['1000', 'một nghìn'],
  ['1001', 'một nghìn không trăm linh một'],
  ['1010', 'một nghìn không trăm mười'],
  ['1015', 'một nghìn không trăm mười lăm'],
  ['1050', 'một nghìn không trăm năm mươi'],
  ['1100', 'một nghìn một trăm'],
  ['2015', 'hai nghìn không trăm mười lăm'],
  ['15000', 'mười lăm nghìn'],
  ['21000', 'hai mươi mốt nghìn'],
  ['100500', 'một trăm nghìn năm trăm'],
  ['1000000', 'một triệu'],
  ['1000005', 'một triệu không trăm linh năm'],
  ['1001000', 'một triệu không trăm linh một nghìn'],
  ['1500000', 'một triệu năm trăm nghìn'],
  ['10500000', 'mười triệu năm trăm nghìn'],
  ['21021021', 'hai mươi mốt triệu không trăm hai mươi mốt nghìn không trăm hai mươi mốt'],
  ['100000000', 'một trăm triệu'],
  ['999999999', 'chín trăm chín mươi chín triệu chín trăm chín mươi chín nghìn chín trăm chín mươi chín'],
  ['1000000000', 'một tỷ'],
  ['1000000005', 'một tỷ không trăm linh năm'],
  ['1000500000', 'một tỷ năm trăm nghìn'],
  ['1001500000', 'một tỷ không trăm linh một triệu năm trăm nghìn'],
  ['12345678901', 'mười hai tỷ ba trăm bốn mươi lăm triệu sáu trăm bảy mươi tám nghìn chín trăm linh một'],
  ['1000000000000', 'một nghìn tỷ'],
  ['5000000000000000', 'năm triệu tỷ'],
  [
    '999999999999999999',
    'chín trăm chín mươi chín triệu chín trăm chín mươi chín nghìn chín trăm chín mươi chín tỷ chín trăm chín mươi chín triệu chín trăm chín mươi chín nghìn chín trăm chín mươi chín',
  ],
];

describe('amountInWords', () => {
  it.each(READ)('reads %s as "%s"', (amount, words) => {
    expect(amountInWords(amount)).toBe(words);
  });

  it('says "linh" for a missing tens digit, never "lẻ", and keeps "không trăm" for a group after the first one read', () => {
    expect(amountInWords('105')).toContain('linh');
    expect(amountInWords('1000000005')).toBe('một tỷ không trăm linh năm');
    // The first group read has no "không trăm", whatever its length.
    expect(amountInWords('5')).toBe('năm');
    expect(amountInWords('15')).toBe('mười lăm');
    for (const [, words] of READ) expect(words).not.toContain('lẻ');
  });

  it('reads leading zeros and a fractional part that is all zeros as the whole number', () => {
    expect(amountInWords('0150000')).toBe(amountInWords('150000'));
    expect(amountInWords('2000000.00')).toBe('hai triệu');
    expect(amountInWords('2000000.000')).toBe('hai triệu');
    expect(amountInWords('000')).toBe('không');
    expect(amountInWords('000.00')).toBe('không');
    expect(amountInWords('  1500000  ')).toBe('một triệu năm trăm nghìn');
  });

  it('refuses with null what has no reading, and never rounds or guesses', () => {
    // A negative amount, and any sign.
    for (const input of ['-5', '-0', '+5']) expect(amountInWords(input), input).toBeNull();
    // A fractional part that is not all zeros: an amount of dong has no hao or xu, so it is not read and not rounded.
    for (const input of ['1.5', '1.50', '1.05', '0.01', '1500000.5']) expect(amountInWords(input), input).toBeNull();
    // Separators, exponents, spaces inside, empty and non-numeric text.
    for (const input of ['1,500', '1.500.000', '1e3', '12 34', '', '  ', 'abc', '1.', '.5', '١٢٣']) expect(amountInWords(input), input).toBeNull();
    // More digits than the largest group name ("triệu tỷ") can say.
    expect(AMOUNT_IN_WORDS_MAX_DIGITS).toBe(18);
    expect(amountInWords('1'.padEnd(18, '0'))).not.toBeNull();
    expect(amountInWords('1'.padEnd(19, '0'))).toBeNull();
    expect(amountInWords('0'.repeat(30) + '5')).toBe('năm');
  });
});

describe('dongInWords', () => {
  it('writes the words with a capital first letter, the currency and "chẵn", as an amount is written on a voucher', () => {
    expect(dongInWords('1500000')).toBe('Một triệu năm trăm nghìn đồng chẵn');
    expect(dongInWords('21')).toBe('Hai mươi mốt đồng chẵn');
    expect(dongInWords('0')).toBe('Không đồng chẵn');
    expect(dongInWords('2000000.00')).toBe('Hai triệu đồng chẵn');
  });

  it('is null where amountInWords is', () => {
    for (const input of ['-1', '1.5', '', 'abc', '1'.padEnd(19, '0')]) expect(dongInWords(input), input).toBeNull();
  });
});
