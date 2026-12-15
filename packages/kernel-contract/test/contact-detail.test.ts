// SPDX-License-Identifier: AGPL-3.0-only
// The rule for a way to reach someone in a text (#7589, #7667, #8894): the forms it must find, however the text is spelled, and the forms it must leave alone.
import { describe, expect, it } from 'vitest';
import { holdsContactDetail, normaliseContactText } from '../src/index.ts';

describe('holdsContactDetail', () => {
  it('finds a plain link, email address and phone number', () => {
    expect(holdsContactDetail('Xem https://evil.example/x')).toBe(true);
    expect(holdsContactDetail('Gọi www.evil.example')).toBe(true);
    expect(holdsContactDetail('Mail anh@evil.example')).toBe(true);
    expect(holdsContactDetail('Gọi 0912 345 678 ngay')).toBe(true);
    expect(holdsContactDetail('Gọi 0912.345.678')).toBe(true);
    expect(holdsContactDetail('Gọi 0912-345-678')).toBe(true);
    expect(holdsContactDetail('Gọi 0912345678')).toBe(true);
    expect(holdsContactDetail('Gọi +84 912 345 678')).toBe(true);
    expect(holdsContactDetail('Gọi 84.901.234.567')).toBe(true);
  });

  it('finds a phone number split by zero-width characters, no-break spaces or the soft hyphen', () => {
    expect(holdsContactDetail('Gọi 090​1234567')).toBe(true);
    expect(holdsContactDetail('Gọi 090‍123‌4567')).toBe(true);
    expect(holdsContactDetail('Gọi 090 123 4567')).toBe(true);
    expect(holdsContactDetail('Gọi 090 123 4567')).toBe(true);
    expect(holdsContactDetail('Gọi 090­1234567')).toBe(true);
    expect(holdsContactDetail('Gọi 090 123 4567')).toBe(true);
  });

  it('finds full-width digits and a full-width at sign, and a link or an address with a hidden character', () => {
    expect(holdsContactDetail('Gọi ０９０１２３４５６７')).toBe(true);
    expect(holdsContactDetail('Mail anh＠evil.example')).toBe(true);
    expect(holdsContactDetail('Mail anh@evil​.example')).toBe(true);
    expect(holdsContactDetail('Xem ｈｔｔｐｓ://evil.example')).toBe(true);
    expect(holdsContactDetail('Xem ht​tps://evil.example')).toBe(true);
  });

  it('finds a phone number whose area or country code is in brackets', () => {
    expect(holdsContactDetail('Gọi (090) 1234567')).toBe(true);
    expect(holdsContactDetail('Gọi (090) 123 4567')).toBe(true);
    expect(holdsContactDetail('Gọi (028) 3822 1234')).toBe(true);
    expect(holdsContactDetail('Gọi (+84) 901234567')).toBe(true);
    expect(holdsContactDetail('Gọi (84) 901 234 567')).toBe(true);
  });

  it('leaves alone plain names, counts, short numbers and dates', () => {
    expect(holdsContactDetail('Gửi báo giá cho khách')).toBe(false);
    expect(holdsContactDetail('Gửi 3 bản cho 12 khách')).toBe(false);
    expect(holdsContactDetail('Họp lúc 14:30 ngày 08/12')).toBe(false);
    expect(holdsContactDetail('Nộp hồ sơ trước 2026-12-08')).toBe(false);
    expect(holdsContactDetail('Chốt hợp đồng hạn 08-12-2026')).toBe(false);
    expect(holdsContactDetail('Chốt hạn 08.12.2026')).toBe(false);
    expect(holdsContactDetail('Báo cáo (2026) gửi trước 5 ngày')).toBe(false);
    expect(holdsContactDetail('Việc (1) và việc (2)')).toBe(false);
    expect(holdsContactDetail('')).toBe(false);
  });

  it('leaves alone an amount with a currency mark or with dots as thousands separators', () => {
    expect(holdsContactDetail('Báo giá 1.500.000.000đ')).toBe(false);
    expect(holdsContactDetail('Báo giá 1.500.000.000 đồng')).toBe(false);
    expect(holdsContactDetail('Báo giá 1.500.000.000 VND')).toBe(false);
    expect(holdsContactDetail('Báo giá 250 000 000 VND')).toBe(false);
    expect(holdsContactDetail('Báo giá 250 000 000đ')).toBe(false);
    expect(holdsContactDetail('Báo giá 250.000.000')).toBe(false);
    expect(holdsContactDetail('Báo giá 1.500.000₫')).toBe(false);
    expect(holdsContactDetail('Báo giá 5000000000đ')).toBe(false);
    expect(holdsContactDetail('Báo giá $1.500.000')).toBe(false);
    expect(holdsContactDetail('Báo giá 1.500.000 USD')).toBe(false);
  });

  it('still finds a number that only looks like an amount: one starting with 0, after a plus sign, or with spaces and no currency mark', () => {
    expect(holdsContactDetail('Gọi 0901.234.567')).toBe(true);
    expect(holdsContactDetail('Gọi +84.901.234.567')).toBe(true);
    expect(holdsContactDetail('Gọi 250 000 000')).toBe(true);
    expect(holdsContactDetail('Gọi 0912345678đ')).toBe(true);
  });
});

describe('normaliseContactText', () => {
  it('says the text the way the renderers print it', () => {
    expect(normaliseContactText('０９０​1234567')).toBe('0901234567');
    expect(normaliseContactText('a b c')).toBe('a b c');
    expect(normaliseContactText('(090) 1234567')).toBe('090 1234567');
    expect(normaliseContactText('(+84) 901234567')).toBe('+84 901234567');
    expect(normaliseContactText('(2026) báo cáo')).toBe('(2026) báo cáo');
  });
});
