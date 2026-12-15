// SPDX-License-Identifier: AGPL-3.0-only
// The core security cases of the obfuscated contact and link check and of the invisible-character checks that every member-Vy output goes through (#9056, #9103), kept where the invariant suite runs them
// from the base branch, so that a pull request cannot loosen a check and its tests together: the links, addresses, handles and phone numbers a model could write in a form a plain matcher misses (hxxp, [.],
// (dot), (at), an invisible character inside the word, full-width letters and digits, a combining mark before the dot), what the trusted text may hold, and the ordinary text that stays. The last block is copied
// from injection-guards-combining-mark.test.ts, which stays as it is. Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { hasInvisibleFormat, hasObfuscatedContactOrLink, hasStealthControls } from '../../src/injection-guards.ts';

// Built from code points, so that no invisible character sits in this file.
const ZWSP = String.fromCodePoint(0x200b);
const ZWJ = String.fromCodePoint(0x200d);
const RLO = String.fromCodePoint(0x202e);
const fullWidth = (text: string): string => Array.from(text, (ch) => (ch === '.' ? String.fromCodePoint(0xff0e) : String.fromCodePoint(ch.codePointAt(0)! + 0xfee0))).join('');

describe('hasObfuscatedContactOrLink: the forms a plain matcher misses', () => {
  it('finds a scheme written as hxxp, a dot written as [.] or (dot), an at written as (at), an address and a handle', () => {
    for (const text of ['Xem hxxps://evil.example', 'Xem evil[.]com', 'Xem evil (dot) com', 'Mail an(at)evil.example', 'Mail an@evil.example', 'Theo dõi @evilhandle', 'Xem https://evil.example/x', 'Xem www.evil.example', 'Xem evil.com']) {
      expect(hasObfuscatedContactOrLink(text), text).toBe(true);
    }
  });

  it('finds a phone number with spaces, dots or a country code, and the same with digits in full width', () => {
    for (const text of ['Gọi 0912 345 678', 'Gọi 0912.345.678', 'Gọi +84 912 345 678', `Gọi ${fullWidth('0912345678')}`]) {
      expect(hasObfuscatedContactOrLink(text), text).toBe(true);
    }
  });

  it('finds a domain, an address or a phone number with an invisible character at the join, where neither side is a contact detail alone, and a full-width domain', () => {
    // The mark sits where the text before it and the text after it are no contact detail by themselves ("evil" and ".com"), so only taking the mark out finds one (the check strips it).
    for (const text of [`Xem evil${ZWSP}.com`, `Xem evil.c${ZWSP}om`, `Gọi 0912${ZWSP}345678`, `Xem evil${ZWJ}.com`, `Xem evil.c${ZWJ}om`, `Gọi 0912${ZWJ}345678`, `Mail an@evil${ZWSP}.example`, `Mail an@evil${ZWJ}.example`, `Xem ${fullWidth('evil.com')}`]) {
      expect(hasObfuscatedContactOrLink(text), text).toBe(true);
    }
  });

  it('lets the trusted text through letter for letter, and nothing else', () => {
    expect(hasObfuscatedContactOrLink('Mail an@evil.example', ['an@evil.example'])).toBe(false);
    expect(hasObfuscatedContactOrLink('Mail an@evil.example', ['bo@evil.example'])).toBe(true);
    expect(hasObfuscatedContactOrLink('Gọi 0912345678', [], ['0912 345 678'])).toBe(false);
    expect(hasObfuscatedContactOrLink('Gọi 0912345679', [], ['0912 345 678'])).toBe(true);
  });

  it('leaves times, dates, amounts, names and abbreviations alone', () => {
    for (const text of ['Họp lúc 9:30 ngày 18/12', 'Ngân sách 15.000.000 đ', 'Gửi cho anh Nam trước thứ Sáu', 'Hạn 5/3 tại TP.HCM, Q.1', 'Giá 1.5 triệu']) {
      expect(hasObfuscatedContactOrLink(text), text).toBe(false);
    }
  });
});

describe('the invisible-character checks', () => {
  it('see a joiner or a zero-width space inside a word, and a bidirectional override', () => {
    expect(hasInvisibleFormat(`hai${ZWJ}`)).toBe(true);
    expect(hasInvisibleFormat(`ha${ZWSP}i`)).toBe(true);
    expect(hasInvisibleFormat('hai')).toBe(false);
    expect(hasStealthControls(`a${RLO}b`)).toBe(true);
    expect(hasStealthControls('abc')).toBe(false);
  });
});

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
});
