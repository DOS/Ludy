// SPDX-License-Identifier: AGPL-3.0-only
// Quantities and unit prices typed in the reader's own way (#8169): "1.500.000" and "1,5" in Vietnamese, the reverse in English. Never a guess:
// an ambiguous text is unclear and is not sent as typed.
import { describe, expect, it } from 'vitest';
import { decimalToSend, readDecimal, showDecimal } from '../src/lib/decimal-input.ts';

const ok = (value: string) => ({ kind: 'ok', value });
const unclear = { kind: 'unclear' };

describe('readDecimal in Vietnamese', () => {
  it('reads a grouped whole number and a decimal comma', () => {
    expect(readDecimal('1.500.000', 'vi')).toEqual(ok('1500000'));
    expect(readDecimal('1.500', 'vi')).toEqual(ok('1500'));
    expect(readDecimal('1,5', 'vi')).toEqual(ok('1.5'));
    expect(readDecimal('0,25', 'vi')).toEqual(ok('0.25'));
    expect(readDecimal('1.500.000,125', 'vi')).toEqual(ok('1500000.125'));
    expect(readDecimal('  42 ', 'vi')).toEqual(ok('42'));
  });

  it('refuses a dot that is not a group mark: it could be 1,5 or 15', () => {
    for (const text of ['1.5', '1.50', '12.5', '1.5000', '1.500.00', '.5', '1.']) expect(readDecimal(text, 'vi'), text).toEqual(unclear);
  });

  it('refuses mixed forms, an English reading, letters and a second decimal mark', () => {
    for (const text of ['1,500.5', '1,500,000', '1,5,5', '1,', ',5', '1a', '1 500', 'abc', '--1']) expect(readDecimal(text, 'vi'), text).toEqual(unclear);
  });
});

describe('readDecimal in English', () => {
  it('reads a grouped whole number and a decimal dot', () => {
    expect(readDecimal('1,500,000', 'en')).toEqual(ok('1500000'));
    expect(readDecimal('1,500.5', 'en')).toEqual(ok('1500.5'));
    expect(readDecimal('1.5', 'en')).toEqual(ok('1.5'));
  });

  it('refuses the Vietnamese forms', () => {
    for (const text of ['1,5', '1.500.000', '1,500,5', '1.500,5']) expect(readDecimal(text, 'en'), text).toEqual(unclear);
  });
});

describe('readDecimal shapes common to both', () => {
  it('says empty for nothing typed and strips leading zeros without touching the digits', () => {
    expect(readDecimal('', 'vi')).toEqual({ kind: 'empty' });
    expect(readDecimal('   ', 'en')).toEqual({ kind: 'empty' });
    expect(readDecimal('007', 'vi')).toEqual(ok('7'));
    expect(readDecimal('0', 'vi')).toEqual(ok('0'));
  });

  it('keeps long digit strings exact, as text', () => {
    expect(readDecimal('123.456.789.012', 'vi')).toEqual(ok('123456789012'));
    expect(readDecimal('0,000001', 'vi')).toEqual(ok('0.000001'));
  });

  it('takes a minus sign only where the price is signed (an adjustment invoice)', () => {
    expect(readDecimal('-1.500', 'vi')).toEqual(unclear);
    expect(readDecimal('-1.500', 'vi', { signed: true })).toEqual(ok('-1500'));
    expect(readDecimal('-1,5', 'vi', { signed: true })).toEqual(ok('-1.5'));
    expect(readDecimal('-0', 'vi', { signed: true })).toEqual(ok('0'));
  });
});

describe('showDecimal and decimalToSend', () => {
  it('writes the plain value the reader\'s way', () => {
    expect(showDecimal('1500000', 'vi')).toBe('1.500.000');
    expect(showDecimal('1500000', 'en')).toBe('1,500,000');
    expect(showDecimal('1.5', 'vi')).toBe('1,5');
    expect(showDecimal('-1500.25', 'vi')).toBe('-1.500,25');
    expect(showDecimal('12', 'vi')).toBe('12');
  });

  it('sends the plain decimal, and nothing for an empty or an unclear text', () => {
    expect(decimalToSend('1.500.000', 'vi')).toBe('1500000');
    expect(decimalToSend('1,5', 'vi')).toBe('1.5');
    expect(decimalToSend('1.5', 'vi')).toBe('');
    expect(decimalToSend('', 'vi')).toBe('');
  });
});
