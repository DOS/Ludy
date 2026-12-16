// SPDX-License-Identifier: AGPL-3.0-only
// A combining mark in the label before the dot does not hide a bare domain from the obfuscated contact or link check (#9056).
import { describe, expect, it } from 'vitest';
import { hasObfuscatedContactOrLink } from '../src/injection-guards.ts';

describe('hasObfuscatedContactOrLink: a combining mark in a bare domain (#9056)', () => {
  it('finds a domain whose label ends in a mark that has no precomposed form', () => {
    for (const text of ['Xem evil\u0338.com', 'Xem evil\u0338.vn', 'Mở sub.evil\u0338.com/x', 'Xem abc\u20e3.com', 'Xem 360\u0301.vn']) {
      expect(hasObfuscatedContactOrLink(text), text).toBe(true);
    }
  });

  it('lets through what the trusted text holds, and stays quiet on Vietnamese text with combining diacritics (NFD)', () => {
    expect(hasObfuscatedContactOrLink('Xem evil\u0338.com', ['Link: evil\u0338.com'])).toBe(false);
    for (const text of ['Hồ Chí Minh'.normalize('NFD'), `Họp tại ${'Hồ Chí Minh'.normalize('NFD')}, TP.HCM, v.v.`, 'Nguyễn Văn Á gửi báo giá trước 5/3']) {
      expect(hasObfuscatedContactOrLink(text), text).toBe(false);
    }
  });

  it('works on 300,000 characters of marks without taking long', () => {
    for (const text of [`a${'\u0338'.repeat(300_000)}.com`, `a\u0338.`.repeat(150_000), 'a\u0338'.repeat(150_000)]) {
      const started = Date.now();
      hasObfuscatedContactOrLink(text);
      expect(Date.now() - started).toBeLessThan(2000);
    }
  });

  it('finds a mark in or after the ending of a bare domain, and a port after it (#9066)', () => {
    for (const text of ['Xem evil.c\u0338om', 'Xem evil.co\u0338m', 'Xem evil.com\u0338', 'Xem evil\u0338.c\u0338o\u0338m', 'Xem evil.com:8080', 'Xem evil.vn:443/x']) expect(hasObfuscatedContactOrLink(text), text).toBe(true);
    for (const text of ['Giờ họp: 9.30', 'Xin chào anh Nam', 'Tỷ lệ 9.5: 1']) expect(hasObfuscatedContactOrLink(text), text).toBe(false);
  });
});
