// SPDX-License-Identifier: AGPL-3.0-only
// The core security cases of the contact rule (`holdsContactDetail`, `scrubContactDetails`, `normaliseContactText`), kept where the invariant suite runs them from the base branch (#9103), so that a pull request
// cannot loosen the rule and its tests together. What the rule must find however a text is spelled (links, addresses, phone numbers with every separator, invisible character, look-alike letter and digit of
// another script, bare domains with a combining mark), what it must leave alone (names, counts, dates, amounts, abbreviations), the gate of #9068 and #9075 (no loosening in a text with a phone sign or a
// personal label) and the linear time on hostile runs. Copied from contact-detail.test.ts, which stays as it is. Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { holdsContactDetail, normaliseContactText, scrubContactDetails } from '../../src/contact-detail.ts';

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
    expect(holdsContactDetail('Gọi 090\u200b1234567')).toBe(true);
    expect(holdsContactDetail('Gọi 090\u200d123\u200c4567')).toBe(true);
    expect(holdsContactDetail('Gọi 090\u00a0123\u00a04567')).toBe(true);
    expect(holdsContactDetail('Gọi 090\u2009123\u20094567')).toBe(true);
    expect(holdsContactDetail('Gọi 090\u00ad1234567')).toBe(true);
    expect(holdsContactDetail('Gọi 090\u2028123\u20284567')).toBe(true);
  });

  it('finds full-width digits and a full-width at sign, and a link or an address with a hidden character', () => {
    expect(holdsContactDetail('Gọi ０９０１２３４５６７')).toBe(true);
    expect(holdsContactDetail('Mail anh＠evil.example')).toBe(true);
    expect(holdsContactDetail('Mail anh@evil\u200b.example')).toBe(true);
    expect(holdsContactDetail('Xem ｈｔｔｐｓ://evil.example')).toBe(true);
    expect(holdsContactDetail('Xem ht\u200btps://evil.example')).toBe(true);
  });

  it('finds a phone number whose area or country code is in brackets', () => {
    expect(holdsContactDetail('Gọi (090) 1234567')).toBe(true);
    expect(holdsContactDetail('Gọi (090) 123 4567')).toBe(true);
    expect(holdsContactDetail('Gọi (028) 3822 1234')).toBe(true);
    expect(holdsContactDetail('Gọi (+84) 901234567')).toBe(true);
    expect(holdsContactDetail('Gọi (84) 901 234 567')).toBe(true);
    expect(holdsContactDetail('Gọi [028] 38221234')).toBe(true);
    expect(holdsContactDetail('Gọi 0901\u2013234\u2013567')).toBe(true);
    expect(holdsContactDetail('Gọi 0901\u2014234\u2014567')).toBe(true);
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
    expect(holdsContactDetail('Khoản (1000) 200000')).toBe(false);
    expect(holdsContactDetail('Tầng (12) 3456789')).toBe(false);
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
    expect(holdsContactDetail('Gọi 1 0901234567 đ')).toBe(true);
    expect(holdsContactDetail('Báo giá 5 0901234567 VND')).toBe(true);
  });

  // The strings of the security review of #8898: each was flagged before the amount exemption and must stay flagged.
  it('flags a dotted group of phone length that is no round amount, with or without a currency mark (#8898 review)', () => {
    for (const title of ['Gọi 901.234.567', 'Gọi 912.345.678', 'Gọi 389.123.456', 'Gọi 2.838.221.234', 'Gọi 842.838.221.234', 'Gọi 0, 901.234.567', 'Gọi 1.500.000đ 901.234.567']) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
  });

  it('flags a number of phone length followed by a currency mark, the 84 forms included (#8898 review)', () => {
    for (const title of [
      'Gọi 84 901 234 567 đ',
      'Gọi 84.901.234.567 đ',
      'Gọi 84901234567đ',
      'Gọi 84901234567 VND',
      'Gọi 901234567đ',
      'Gọi 10901234567đ',
      'Gọi 901 234 567 Đ',
      'Gọi 901 234 567 DONG',
      'Gọi 901 234 567 $',
      'Gọi 901 234 567 €',
      'Gọi 901.234.567\u200bđ',
    ]) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
  });

  it('flags a number behind a plus sign however the plus sign is separated, and a bracketed 84 (#8898 review)', () => {
    for (const title of ['Gọi + 84 901 234 567 đ', 'Gọi +\u00a084 901 234 567đ', 'Gọi +\u200b84 901 234 567 đ', 'Gọi (+84) 901 234 567 đ', 'Gọi (84) 901 234 567 đ', 'Gọi (84)901234567đ']) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
  });

  // The strings of the second security review of #8898.
  it('flags a phone number behind an amount: a run with dots and spaces is never an amount (#8898 second review)', () => {
    for (const title of ['Gọi 1.500.000 901.234.567', 'Chi 500.000 901.234.567', 'Gọi 1.000 901.234.567', 'Gọi 500.000 901 234 567 đ', 'Gọi 1 000 901 234 567đ', 'Gọi 1.500.000 901.234.567 đ']) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
  });

  it('flags a run of 13 digits or more that does not end in 000000, with dots or a currency mark (#8898 second review)', () => {
    for (const title of [
      'Gọi 1.234.567.890.123',
      'Gọi 1.000.901.234.567',
      'Gọi 1.084.901.234.567',
      'Gọi 12.345.678.901.234 VND',
      'Gọi 8613812345678đ',
      'Gọi 6281234567890đ',
      'Gọi 4915112345678đ',
      'Gọi 1234901234567đ',
      'Gọi 9012345671234đ',
    ]) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
  });

  it('flags a local landline of 7 or 8 digits unless it is a round amount (#8898 second review)', () => {
    for (const title of ['Gọi 38.221.234', 'Gọi 38 221 234 đ', 'Gọi 38.221.234 901.234.567', 'Gọi 3822 1234 5678']) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
  });

  it('looks back for the plus sign over any number of spaces and over every opening bracket, and reads 84 closed by a bracket as +84 (#8898 second review)', () => {
    for (const title of [
      'Gọi +         84901000000đ',
      `Gọi +${' '.repeat(40)}84901000000đ`,
      'Gọi +\u200b\u00a0 \u200b(84901000000đ',
      'Gọi +{84901000000đ',
      'Gọi +<84901000000đ',
      'Gọi +[84901000000đ',
      'Gọi <84> 901 234 567 đ',
      'Gọi {84} 901 234 567 đ',
      'Gọi 84) 901 234 567 đ',
      'Gọi 84] 901.000.000đ',
      'Gọi 84} 901000000đ',
      'Gọi 84> 901.000.000đ',
      'Gọi (84) 901.000.000đ',
    ]) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
  });

  // The four forms the PO requires, exactly as written.
  it('flags the four required forms (#8898 second review)', () => {
    for (const title of ['Gọi anh Nam 912.345.678', 'Gọi 901 234 567$', 'Gọi 901 234 567€', 'Gọi + 84 901 234 567đ']) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
  });

  // The strings of the third security review of #8898.
  it('flags a phone number cut into small dotted and spaced pieces: a run with dots and spaces is never an amount (#8898 third review)', () => {
    for (const title of [
      'Gọi 84.901 234.567',
      'Gọi 91.234 5.678',
      'Gọi 9.012 345.678',
      'Gọi 90.123 45.678',
      'Gọi 9.123 456.789',
      'Gọi 901.234 567.890',
      'Gọi 901.234 567đ',
      'Gọi 901.234 567 đ',
      'Gọi 912.345 678 đ',
      'Gọi 912.345 678 VND',
      'Gọi 84.901 234 567 đ',
      'Gọi 1.500.000 901.234 567đ',
      'Gọi 1.500 901.234 567đ',
      'Gọi 901.234\u00a0567đ',
    ]) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
  });

  it('flags a run of more than 12 digits even when it ends in zeros (#8898 third review)', () => {
    for (const title of ['Gọi 901.234.567.000.000', 'Gọi 901234567000000đ', 'Gọi 84.901.234.567.000.000', 'Báo giá 1.500.000.000.000', 'Gọi 1 084 901 234 567 đ']) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
  });

  it('looks back over colons and a tel prefix, and over spaces inside the bracket of an 84 (#8898 third review)', () => {
    for (const title of [
      'Gọi +tel:84901000000đ',
      'Gọi +: 84901000000đ',
      'Gọi tel:+84901000000đ',
      'Gọi tel: + 84 901 000 000 đ',
      'Gọi ( 84 ) 901 000 000 đ',
      'Gọi 84 ) 901 000 000 đ',
      'Gọi [ 84 ] 901.000.000đ',
      'Gọi <84> 901 000 000 đ',
      'Gọi {84} 901 000 000 đ',
      'Gọi 84) 901 000 000 đ',
    ]) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
  });

  // The strings of the fourth security review of #8898: a country, area or tel prefix cut from the number by punctuation.
  it('flags a number behind a plus sign, tel or an area code however much punctuation lies between them (#8898 fourth review)', () => {
    for (const title of [
      'Gọi +84:901.000.000đ',
      'Gọi tel:84901000000đ',
      'Gọi +84:38.221.234đ',
      'Gọi +84: 38.221.234 đ',
      'Gọi +84(38.221.234đ',
      'Gọi +84 (38.221.234đ',
      'Gọi tel:+84:38.221.234đ',
      'Gọi +84:3.822.123đ',
      'Gọi +84[38.221.000',
      'Gọi +84<38 221 000 đ',
      'Gọi tel:38.221.234đ',
      'Gọi tel:38.221.000',
      'Gọi +84 : 901.000.000đ',
      'Gọi +84\uff1a901.000.000đ',
      'Gọi TEL:84 901 000 000 đ',
      'Gọi tel 901.000.000đ',
      'Gọi +84;901.000.000đ',
      'Gọi +84/38.221.234đ',
      'Gọi +84,38.221.234đ',
      'Gọi 028:38.221.234đ',
      'Gọi (28) 38.221.234đ',
      'Gọi 901.000.000.912.000.000đ',
      'Gọi (84 ) 901.000.000đ',
      'Gọi ( 84 ) 901.000.000đ',
      'Gọi 84 ) 901.000.000đ',
    ]) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
  });
});

describe('holdsContactDetail: separators, invisible characters and phone words (#8958)', () => {
  it('finds a phone number whose groups are joined by a comma, slash, underscore, middle dot, ideographic full stop or bracket', () => {
    for (const title of [
      'Gọi 0901,234,567',
      'Gọi 0901/234/567',
      'Gọi 0901_234_567',
      'Gọi 0901\u00b7234\u00b7567',
      'Gọi 0901\u3002234\u3002567',
      'Gọi 090)1234567',
      'Gọi 090(1234567',
      'Gọi 0901\uff0c234\uff0c567',
      'Gọi 0901\uff0f234\uff0f567',
      'Gọi +84 28/38.221.234đ',
    ]) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
  });

  it('finds a phone number split by characters that print as nothing but are no format character', () => {
    for (const title of [
      'Gọi 0901\u034f234\u034f567',
      'Gọi 0901\ufe00234\ufe0f567',
      'Gọi 0901\u17b4234567',
      'Gọi 0901\u180b234567',
      'Gọi 0901\u{e0100}234567',
      'Gọi 0901\u2800234567',
      'Gọi 0901\u3164234567',
      'Gọi 0901\u115f234567',
    ]) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
  });

  it('keeps amounts, short numbers, dates and year ranges unflagged however they are joined', () => {
    for (const title of [
      'Báo giá 1,500,000đ',
      'Báo giá 1,500,000',
      'Chi 1,500,000,000đ',
      'Báo giá 250,000,000 VND',
      'Hết hạn 12/2026',
      'Chia 5/3',
      'Mục 1,2,3,4,5',
      'Từ 10/12/2026 đến 15/12/2026',
      'Năm 2026-2027',
      'Năm 2026 - 2027',
      'Năm học 2026\u20132027',
      'Khách sạn hotel 1.500.000đ',
      'Phone hay hotline đều tốt',
      'Báo giá (28) 38.221.000',
      'Khoản (1000) 200000',
    ]) {
      expect(holdsContactDetail(title), title).toBe(false);
    }
  });

  // The strings of the security review of #8902 (LOW), added to #8958 by the PO.
  it('finds a bare domain whatever its ending, and an email or a number written with full-width or ideographic characters', () => {
    for (const title of [
      'Thanh toán tại evil.pro',
      'zalo 0\uff1901234567',
      'mail a\uff20b\u3002vn',
      'Vào acme.vn/bao-gia để xem',
      'Xem sub.evil.example',
      'Vào evil.pro:8080/x',
      'Thanh toán tại evil\u3002pro',
      'Thanh toán tại evil\u2024pro',
      'Thanh toán tại evil\ufe52pro',
      'Thanh toán tại evil\uff61pro',
      'Vào (evil.pro).',
      'Xem evil.pro, rồi gọi',
      'Vào \uff45\uff56\uff49\uff4c\uff0e\uff50\uff52\uff4f',
      'Vào evil.zip',
      'Thanh toán tại Evil.PRO',
      'Thanh toán tại Evil.Pro',
      'Vào ABC.COM',
      'Vào Zalo.Me',
      'Vào GOO.GL',
      'Vào sub.Evil.NET/x',
    ]) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
  });

  it('leaves abbreviations, names with a dot, times, versions and file names alone', () => {
    for (const title of [
      'Họp tại TP.HCM',
      'Họp ở Q.1',
      'Họp ở TP.HN',
      'Tại TP.HCM, Q.3, P.5',
      'Gửi anh Nam, chị Lan v.v.',
      'ví dụ e.g. hoặc i.e. như sau',
      'Gửi bao-gia.pdf cho khách',
      'Báo giá file.xlsx',
      'Sửa Next.js và node.js',
      'Xem Mr.Nam và Ms.Lan',
      'Họp lúc 9.30',
      'Phiên bản v2.0.1',
      'Giảm 3.5% tháng 12.',
      'Kết thúc.Sau đó',
      'Ok. xong.',
    ]) {
      expect(holdsContactDetail(title), title).toBe(false);
    }
  });

  // MEDIUM-1 of the security review of #8904: the text an MCP client is sent is plainLine of the title, so every character it drops or turns into a space must not hide a phone number.
  it('finds a phone number split by every character plainLine drops or turns into a space', () => {
    const hidden = [
      '\u2800',
      '\u3164',
      '\u115f',
      '\u1160',
      '\uffa0',
      '\u180b',
      '\u180c',
      '\u180d',
      '\u034f',
      '\ufe00',
      '\ufe0f',
      '\u{e0100}',
      '\ue000',
      '\u{f0000}',
      '\u0378',
      '\ud800',
      '\u0001',
      '\u0007',
      '\u001f',
      '\u2028',
      '\u2029',
      '\u200b',
    ];
    for (const mark of hidden) {
      const title = `Gọi anh Nam 0912${mark}345${mark}678`;
      expect(holdsContactDetail(title), JSON.stringify(title)).toBe(true);
    }
  });

  it('the prep scrubber fails closed on a bare domain or a joined phone number, and keeps a budget line and a list of 0-leading numbers as they are', () => {
    for (const line of ['Ngân sách 2,000,000,000 đồng', 'Chi 1,050,000,000', 'Trực ca 08/12, 09/12, 10/12', 'Phòng 01, 02, 03, 04, 05 tầng 3', 'Mã 0901,0902,0903 và 3 người', 'Tỷ lệ 0,05/0,10/0,15']) {
      expect(scrubContactDetails(line, 200), line).toBe(line);
    }
    expect(scrubContactDetails('Gọi 0901,234,567 nhé', 200)).toBe('');
    expect(scrubContactDetails('Xem \u3010evil.pro\u3011 nhé', 200)).toBe('');
    expect(scrubContactDetails('Web:evil.pro xem', 200)).not.toContain('evil.pro');
  });

  it('finds a bare domain glued to a word or to punctuation, whatever the punctuation (MEDIUM-C2)', () => {
    for (const title of [
      'Vào\u300cevil.pro\u300d',
      'Web(evil.pro)',
      'Web,evil.pro',
      'Web\u2192evil.pro',
      'Web=evil.pro',
      'Web|evil.pro',
      'Web/evil.pro',
      'Web;evil.pro',
      'Web\u3001evil.pro',
      'Web*evil.pro*',
      'Web\u2026evil.pro',
      'evil.pro,nhé',
      'evil.pro\u3001xem',
      'evil.pro\u300dnhé',
      'evil.pro)abc',
      '#evil.pro',
      '\u201eevil.pro\u201c',
      'EVIL.CO.UK',
    ]) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
    for (const title of ['TP.HCM', 'TP.HN', 'Q.1', 'v.v.', 'Mr.Nam', 'Ms.Lan', 'St.John', 'Dr.Who']) {
      expect(holdsContactDetail(title), title).toBe(false);
    }
  });

  it('the prep scrubber fails closed on a five-group phone number and a domain glued to a word, and keeps what is no contact detail', () => {
    for (const line of ['+84 912/34/56/78 nhé', 'Gọi 09,12,34,56,78', 'Web(evil.pro) xem']) expect(scrubContactDetails(line, 200), line).toBe('');
    for (const line of ['Họp tại TP.HCM, Q.3', 'Sửa Next.js và node.js', 'Lớp 06/1, 06/2, 06/3']) expect(scrubContactDetails(line, 200), line).toBe(line);
  });

  // HIGH-1 and LOW-2 of the fourth-round re-review of #8987.
  it('stays linear on a long chain of spaced thousands groups (HIGH-1)', () => {
    // Each call of a text of 300,000 characters takes well under a second; a quadratic walk takes tens of seconds, so a generous bound per call is no flake.
    for (const text of ['1' + ', 000'.repeat(60_000), '1' + ' , 000'.repeat(60_000), '1' + ' \u00b7 000'.repeat(60_000), '0912' + ', 345'.repeat(60_000)]) {
      const started = Date.now();
      holdsContactDetail(text);
      expect(Date.now() - started).toBeLessThan(3000);
      const scrubStarted = Date.now();
      scrubContactDetails(text, 200);
      expect(Date.now() - scrubStarted).toBeLessThan(3000);
    }
  });

  // #9056: a combining mark with no precomposed form hides a bare domain from the host judging.
  it('finds a bare domain with a combining mark before the dot or in the ending (#9056)', () => {
    for (const title of ['Xem evil\u0338.com', 'Xem evil\u0338.vn', 'Xem goo\u0338.gl', 'M\u1edf 360\u0301.cn', 'Xem abc\u20e3.app', 'Xem goo.g\u0338l', 'Xem sub.evil\u0338.com/x']) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
  });

  it('leaves Vietnamese text with combining diacritics (NFD), abbreviations and file names alone (#9056)', () => {
    const nfd = (text: string): string => text.normalize('NFD');
    for (const title of [nfd('H\u1ed3 Ch\u00ed Minh'), `H\u1ecdp t\u1ea1i ${nfd('H\u1ed3 Ch\u00ed Minh')}, ${nfd('Vi\u1ec7t Nam')}.`, 'H\u1ecdp t\u1ea1i TP.HCM, Q.1, v.v.', 'S\u1eeda Next.js', nfd('Nguy\u1ec5n V\u0103n \u00c1 g\u1eedi b\u00e1o gi\u00e1 tr\u01b0\u1edbc 5/3')]) {
      expect(holdsContactDetail(title), title).toBe(false);
    }
  });

  it('works on 300,000 characters of combining marks without taking long (#9056)', () => {
    for (const text of [`a${'\u0338'.repeat(300_000)}.com`, `a\u0338.`.repeat(150_000), 'a\u0338'.repeat(150_000), `1${'\u0301'.repeat(300_000)}.cn`]) {
      const started = Date.now();
      holdsContactDetail(text);
      expect(Date.now() - started).toBeLessThan(3000);
    }
  });
});

describe('holdsContactDetail: amounts, tax codes, barcodes and codes (#9067)', () => {

  it('keeps a person-bound number flagged: CCCD, BHXH and bank account numbers are personal data (Decree 13/2023)', () => {
    for (const text of ['CCCD 079123456789', 'CMND 079123456', 'BHXH 7912345671', 'Mã số BHXH 7912345671', 'STK 0123456789012', 'Số tài khoản 1903 4567 8901', 'Số tài khoản: 9704 1234 5678 9012']) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('keeps a tax code flagged when words stand between the label and the number, or when the label is a part of a word', () => {
    for (const text of ['Mã số thuế công ty 0312345678', 'MST chi nhánh 0312345678-001', 'XMST 0312345678', 'MST 03123456789', 'MST 0312345678-0011']) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('keeps a code flagged behind a phone word, and a prefix that holds a phone word in any spelling', () => {
    for (const text of ['sđt: A1 0912345678', 'Tel: A0912345678', 'Zalo DH0912345678', 'Liên hệ DH0912345678', 'Gọi DH0912345678']) expect(holdsContactDetail(text), text).toBe(true);
    for (const text of ['GOI0912345678', 'LIENHE0912345678', 'SMS0912345678', 'CALLME0912345678', 'ZALOME0912345678', 'TELL0912345678', 'DT0912345678', 'HL0912345678']) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('keeps a code flagged when its dash groups are many or short, and when a punctuation mark or a longer phone word stands in front (second review of #9068)', () => {
    for (const text of ['DH-0-9-1-2-3-4-5-6-7-8', 'DH-0-9-12-34-56-78', 'DH-09-1-2-3-4-5-6-7-8', 'DH-0912-3-4-5-6-7-8', 'DH-8-4-9-1-2-3-4-5-6-7-8', 'DH-1-0-9-1-2-3-4-5-6-7-8']) expect(holdsContactDetail(text), text).toBe(true);
    for (const text of ['Zalo (A0912345678)', 'Zalo/A0912345678', 'Zalo; A0912345678', 'Zalo => A0912345678', 'Zalo "A0912345678"', 'Điện thoại A0912345678', 'Di động A0912345678']) expect(holdsContactDetail(text), text).toBe(true);
    for (const text of ['DTX0912345678', 'LHA0912345678', 'ZLA0912345678', 'AZALOB0912345678', 'HOTEL0912345678']) expect(holdsContactDetail(text), text).toBe(true);
    for (const text of ['BG-202612-0034', 'Đơn hàng 2026: GHN123456789 đã giao']) expect(holdsContactDetail(text), text).toBe(false);
  });

  it('stays linear on hostile runs of codes, labels and amounts', () => {
    const started = Date.now();
    for (const text of ['A1 '.repeat(100000), 'AB-1 '.repeat(60000), '9'.repeat(300000), 'MST 0 '.repeat(50000), '987.654.321 đ '.repeat(20000), 'GHN123456789 '.repeat(20000), `DH-${'1-'.repeat(150000)}1`, `DH-${'0912-'.repeat(60000)}1`]) holdsContactDetail(text);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('holdsContactDetail: no loosening in a text that holds a phone sign or a personal label (PO review of #9068)', () => {
  it('keeps every exemption off when a phone word, a + or a standalone code stands anywhere in the text', () => {
    for (const text of [
      'Gọi MST 0312345678', 'SĐT/MST: 0912345678', '+84 MST 0912345678', 'Hotline MSDN 0912345678', 'Zalo: mã vạch 8935001234562', 'LH EAN 8935001234562',
      'Số điện thoại của em là A0912345678 nhé', 'SĐT chị Lan A0912345678', 'Liên hệ: chị Lan (DH0912345678)', '+84 STK AB0580852205', 'SĐT anh Nam là 987.654.321 đ', 'Zalo chị Lan 987.654.321 đ',
      'Zalo1 A0912345678', 'TEL1A0912345678', 'Gọi\u00a0MST 0312345678', 'ZALO ơi MST 0312345678', 'Di động của em: MST 0312345678', 'FB MST 0312345678', 'Skype: DH-2026-001245 987.654.321 đ', '(028) MST 0312345678',
      'MST 0312345678 liên hệ chị Lan', 'SĐT: 1 GHN1234567890',
    ]) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('keeps a number flagged when a personal label stands anywhere in the text', () => {
    for (const text of ['Số tài khoản VCB0123456789', 'STK: TCB19034567890123', 'CCCD A099123456789', 'BHXH A7912345671', 'MST 0312345678, số tài khoản 12345', 'Tài khoản: MST 0312345678', 'Số TK MST 0312345678', 'CMND DH-2026-001245']) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('caps a code at 13 digits in all', () => {
    for (const text of ['A09123456780987654321', 'DH-09123456780987654321', 'GHN0912345678098765432101234567890123', 'DH-2026-0912345678-1']) expect(holdsContactDetail(text), text).toBe(true);
    expect(holdsContactDetail('DH-2026-001245-7')).toBe(false);
  });

  it('clears a barcode only with a valid EAN-13 check digit, and a label with at most one colon and two spaces', () => {
    expect(holdsContactDetail('Mã vạch 8935001234562')).toBe(false);
    for (const text of ['Mã vạch 8935001234567', 'Mã vạch 8935001234563', 'MST::: 0912345678', 'MST:  : 0912345678', 'MST   0912345678', 'MST : 0912345678', 'MST- 0912345678', 'MST\u00a0\u00a0\u00a00912345678']) expect(holdsContactDetail(text), text).toBe(true);
    for (const text of ['MST 0312345678', 'MST: 0312345678', 'MST:0312345678', 'MST  0312345678']) expect(holdsContactDetail(text), text).toBe(false);
  });

  it('keeps a tax code that starts with 8 flagged (a personal tax code)', () => {
    for (const text of ['MST 8312345671', 'Mã số thuế: 8012345678-001']) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('stays linear on a long text with many phone words and digit runs', () => {
    const started = Date.now();
    for (const text of ['Zalo '.repeat(60000), 'MST 03 '.repeat(50000), '84 '.repeat(100000), `${'tài '.repeat(50000)}khoản`, '0123 '.repeat(60000)]) holdsContactDetail(text);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('reads a mobile number padded with extra digits as a phone number, not a code (PO re-review of #9068)', () => {
    for (const text of ['SN0912345678123', 'A0912345678012', 'A091234567801', 'A8491234567890', 'A00912345678', 'DH-09123456780987', 'GHN84912345678901', 'DH-1-091234567801', 'DH-0912-34567801', 'DH-091-234567801']) expect(holdsContactDetail(text), text).toBe(true);
    for (const text of ['HD-0001234567', 'DH-2026-001245', 'GHN1234567890', 'BG-202612-0034', 'SN20261205001']) expect(holdsContactDetail(text), text).toBe(false);
  });

  it('reads look-alike letters of other scripts and digits of other scripts as the Latin letter and the ASCII digit in the gate (#9070)', () => {
    for (const text of ['Zаlo MST 0312345678', 'Zаlo: GHN1234567890', 'Z\u0430lo 987.654.321 đ', 'ЅĐT MST 0312345678', 'tеl MST 0312345678', 'Zαlo MST 0312345678', '٨٤ MST 0312345678', '٠٢٨ MST 0312345678', '８４ MST 0312345678']) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('reads a phone word that merely starts a token, and a phone word spelled apart with any separator, as a phone sign (#9070)', () => {
    for (const text of ['Zaloem MST 0312345678', 'SĐTanh MST 0312345678', 'Facebookanh MST 0312345678', 'Zalo1 MST 0312345678', 'Z-A-L-O MST 0312345678', 'Z_A_L_O MST 0312345678', 'Z/A/L/O MST 0312345678', 'Z·A·L·O MST 0312345678']) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('adds liên lạc, số máy, nhắn, facebook, messenger and tg to the phone words (#9070)', () => {
    for (const text of ['Liên lạc MST 0312345678', 'Lien lac MST 0312345678', 'Số máy MST 0312345678', 'So may MST 0312345678', 'Nhắn MST 0312345678', 'Nhan tin MST 0312345678', 'Facebook MST 0312345678', 'Messenger MST 0312345678', 'tg MST 0312345678', 'TG: MST 0312345678']) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('adds TK, S.T.K and taikhoan to the personal labels (#9070)', () => {
    for (const text of ['TK VCB1234567890123', 'S.T.K VCB1234567890123', 'taikhoan VCB1234567890123', 'TK MST 0312345678', 's t k MST 0312345678']) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('reads a mobile written without its 0, a service number and a prefix that ends in he as no code (#9070)', () => {
    for (const text of ['DH912345678', 'DH-1-912345678', 'DH-9123456789', 'A1900123456', 'A1800123456', 'XHE0912345678']) expect(holdsContactDetail(text), text).toBe(true);
    for (const text of ['DH-2026-001245', 'GHN1234567890', 'BG-202612-0034', 'HD-0001234567', 'SN20261205001']) expect(holdsContactDetail(text), text).toBe(false);
  });

  it('finds a phone word however far before the code, and 25 or more marks after it (#9070)', () => {
    for (const text of ['SĐT anh Nam A0912345678', 'Zalo số 1 A0912345678', 'Zalo A1 B0912345678', 'Zalo 12345 A0912345678', `Zalo${'!'.repeat(30)} A0912345678`, `Zalo${'-'.repeat(30)}A0912345678`]) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('keeps what dev flags flagged: a code next to a digit of another script, and a stray letter in front of a spelled-apart word (review of #9075)', () => {
    for (const text of ['٥/84 MST 0312345678', '84/٥ MST 0312345678', '١-028 MST 0312345678', 'Giá 987.654.321 đ ٥/84', 'x/Z A L O MST 0312345678', 'x-S.Đ.T MST 0312345678', 'a_Z.A.L.O 987.654.321 đ', 'Z A L O/x MST 0312345678', 'HD s t k_Z A L O 987.654.321đ']) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('reads more look-alike letters, capitals included, and spelled-apart words with a comma or a hyphenation point (review of #9075)', () => {
    for (const text of ['Ζalo MST 0312345678', 'PHOΝE MST 0312345678', 'HOTLIΝE MST 0312345678', 'PΗONE MST 0312345678', 'Ƶalo MST 0312345678', 'ᴢalo MST 0312345678', 'Zalօ MST 0312345678', 'Zɑlo MST 0312345678', 'SÐT MST 0312345678', 'Z‧A‧L‧O MST 0312345678', 'Z, A, L, O MST 0312345678']) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('finds a spelled-apart phone word behind any number of stray letters, and a 9 letter one (second review of #9075, Gemini)', () => {
    for (const text of ['a/b/c/d/e/f/C A L L MST 0312345678', 'a/b/c/d/e/f/g/T E L MST 0312345678', 'q/w/x/y/u/i/v/F A X MST 0312345678', 'm/n/q/r/u/v/w/S M S 987.654.321 đ', 'a/b/c/d/e/Z A L O MST 0312345678', 'm-e-s-s-e-n-g-e-r MST 0312345678', 'd i e n t h o a i MST 0312345678', 't.e.l.e.p.h.o.n.e MST 0312345678', `${'a/'.repeat(40)}Z A L O MST 0312345678`]) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('finds and scrubs a phone number written in digits of other scripts (#9099)', () => {
    for (const text of ['Gọi ٠٩١٢٣٤٥٦٧٨', 'Zalo ०९१२३४५६७८', 'Zalo ๐๙๑๒๓๔๕٦٧٨', 'Gọi ۰۹۱۲۳۴۵۶۷۸', 'Gọi 𝟎𝟗𝟏𝟐𝟑𝟒𝟓𝟔𝟕𝟖', 'Gọi 〇９１２３４５６７８']) {
      expect(holdsContactDetail(text), text).toBe(true);
      const scrubbed = scrubContactDetails(text, 200);
      expect(/[0-9\u0660-\u0669\u0966-\u096f\u0e50-\u0e59]{7}/u.test(scrubbed), scrubbed).toBe(false);
      expect(holdsContactDetail(scrubbed), scrubbed).toBe(false);
    }
    expect(normaliseContactText('Gọi ٠٩١٢٣٤٥٦٧٨')).toBe('Gọi 0912345678');
  });

  it('reads a digit of another script as its ASCII digit in the gate too, and leaves short numbers and words alone (#9099)', () => {
    expect(holdsContactDetail('٨٤ MST 0312345678')).toBe(true);
    expect(holdsContactDetail('Hộp thoại số ٣ đã lưu')).toBe(false);
    expect(scrubContactDetails('Hộp thoại số ٣ đã lưu', 100)).toBe('Hộp thoại số 3 đã lưu');
    expect(holdsContactDetail('Nhân viên MST 0312345678')).toBe(false);
  });

  it('reads look-alikes, a mark inside the word, more separators and swapped characters as a phone sign (#9099)', () => {
    for (const text of ['Ꮓalo MST 0312345678', 'Zɐlo MST 0312345678', 'ʐalo MST 0312345678', 'Žalo MST 0312345678', 'Zal\u0332o MST 0312345678', 'Z~a~l~o MST 0312345678', 'Z*A*L*O MST 0312345678', 'Z|A|L|O MST 0312345678', 'ZaIo MST 0312345678', 'zal0 MST 0312345678', 'ib MST 0312345678', 'inbox MST 0312345678']) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('stays linear on digits of other scripts, marks and look-alike tokens, with a code tail so the gate runs (#9099)', () => {
    const tail = ' DH-2026-001245';
    const started = Date.now();
    for (const text of ['٨'.repeat(100000), 'Z\u0332'.repeat(80000), 'z1i0 '.repeat(50000), '𝟎'.repeat(80000), 'a~'.repeat(60000)]) {
      holdsContactDetail(text + tail);
      scrubContactDetails(text + tail, 300000);
    }
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('finds a chain with one or two digits glued in front of its first group, in ASCII and in other scripts (PO review of #9107)', () => {
    for (const text of [
      '70912/345/678', 'Zalo: 50912/345/678', 'Zalo: 1-0912/345/678', 'Zalo em 5-0912,345,678', 'Zalo: 50203/345/678', 'Zalo 5-0208/123/456', 'Zalo 120912/345/678', 'Gọi 12.0912,345,678',
      '٧0912/345/678', 'Zalo: ٥0912/345/678', 'Zalo em ٥-0912,345,678', 'stk ߉0912/345/678-inbo𝟬x', 'Tel ٥: ３８.２２１.２３４đ',
    ]) {
      expect(holdsContactDetail(text), text).toBe(true);
      const scrubbed = scrubContactDetails(text, 200);
      expect(/[0-9]{7}/u.test(scrubbed), scrubbed).toBe(false);
      expect(holdsContactDetail(scrubbed), scrubbed).toBe(false);
    }
    for (const text of ['1.500.000đ', 'Tổng 2, 000, 000', 'Ngày 12-05-2026', '1-2/3/4 mục', 'Phòng 12.05 tầng 3']) expect(holdsContactDetail(text), text).toBe(false);
  });

  it('leaves lists of amounts and codes alone that the glue and lead rules could cut into a chain (PO review of #9107)', () => {
    for (const text of [
      'Giá 1.000/2.000/3.000 đ', 'Vé 50.000/100.000', 'Phí 2.000, 3.000, 5.000 đồng', 'Giá 1.000;2.000;3.000', 'Ngân sách 10.000.000/20.000.000',
      'Mã 10012/345/678', 'Mã SP 100200/300/400', 'Seri 20240001/0002/0003',
    ]) {
      expect(holdsContactDetail(text), text).toBe(false);
      // (the scrub's own digit run strip, unchanged from dev, still cuts 10.000.000 and 20240001; what matters here is that the text is not held and not emptied)
      expect(scrubContactDetails(text, 200) === '', text).toBe(false);
    }
  });

  it('keeps a phone sign that a mark inside a word would hide when the marks are taken off (PO review of #9107)', () => {
    for (const text of ['x̲zalo nhé, 987.654.321 đ', 'Gọi̲em 987.654.321 đ', 'a\u0301zalo nhé, 987.654.321 đ', 'Za̲l̂o DH-2026-001245(1.500.000']) expect(holdsContactDetail(text), text).toBe(true);
  });
});

describe('normaliseContactText', () => {
  it('says the text the way the renderers print it', () => {
    expect(normaliseContactText('０９０\u200b1234567')).toBe('0901234567');
    expect(normaliseContactText('a\u00a0b\u2009c')).toBe('a b c');
    expect(normaliseContactText('(090) 1234567')).toBe('090 1234567');
    expect(normaliseContactText('(+84) 901234567')).toBe('+84 901234567');
    expect(normaliseContactText('(84) 901 234 567')).toBe('+84 901 234 567');
    expect(normaliseContactText('(2026) báo cáo')).toBe('(2026) báo cáo');
    expect(normaliseContactText('(1000) 200000')).toBe('(1000) 200000');
    expect(normaliseContactText('[028] 38221234')).toBe('028 38221234');
    expect(normaliseContactText('0901\u2013234\u2212567')).toBe('0901-234-567');
    expect(normaliseContactText('0901,234,567')).toBe('0901.234.567');
    expect(normaliseContactText('090)1234567')).toBe('090.1234567');
    expect(normaliseContactText('0901\u034f234\u2800567')).toBe('0901234 567');
    expect(normaliseContactText('user\uff20example\u3002com')).toBe('user@example.com');
    expect(normaliseContactText('evil\u2024pro evil\ufe52pro evil\uff61pro')).toBe('evil.pro evil.pro evil.pro');
    expect(normaliseContactText('1,500,000đ')).toBe('1,500,000đ');
    expect(normaliseContactText('12/2026 và 5/3 và 15/12 - 20/12')).toBe('12/2026 và 5/3 và 15/12 - 20/12');
    expect(normaliseContactText('0901, 234, 567 và 1,500,000')).toBe('0901.234.567 và 1,500,000');
  });
});

describe('scrubContactDetails on long runs without a digit (#8962)', () => {
  it('keeps a long run of phone separators with no digit as it is and in linear time', () => {
    // Each start inside the run used to scan to its end again: 200000 brackets took tens of seconds.
    const run = '('.repeat(200_000);
    const started = Date.now();
    expect(scrubContactDetails(`${run} Họp`, 1_000_000)).toBe(`${run} Họp`);
    expect(scrubContactDetails(`${'+ '.repeat(100_000)}Họp`, 1_000_000)).toBe(`${'+ '.repeat(100_000)}Họp`.trim());
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('still strips a phone run that follows or precedes such a run', () => {
    expect(scrubContactDetails('((((( x 0901 234 567 Họp', 100)).toBe('((((( x Họp');
    expect(scrubContactDetails('Gọi 0901 234 567 ((((( Họp', 100)).toBe('Gọi ((((( Họp');
  });
});
