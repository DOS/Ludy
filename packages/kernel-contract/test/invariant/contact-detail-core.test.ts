// SPDX-License-Identifier: AGPL-3.0-only
// The core security cases of the contact rule (`holdsContactDetail`, `scrubContactDetails`, `normaliseContactText`), kept where the invariant suite runs them from the base branch (#9103), so that a pull request
// cannot loosen the rule and its tests together. What the rule must find however a text is spelled (links, addresses, phone numbers with every separator, invisible character, look-alike letter and digit of
// another script, bare domains with a combining mark), what it must leave alone (names, counts, dates, amounts, abbreviations), the gate of #9068 and #9075 (no loosening in a text with a phone sign or a
// personal label) and the linear time on hostile runs. Copied from contact-detail.test.ts, which stays as it is (in full, as of #9140; the blocks added since #9075 are in it: marks inside a number, the chain gaps behind a phone word, the numerals of #9108, the separators of #9140). Self-contained: it imports only the code under test.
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

  it('keeps an amount after a word, a number list or a bracketed count unflagged (#8898 fourth review)', () => {
    for (const title of ['Khách sạn hotel 1.500.000đ', 'Chi 1.500.000, 2.000.000đ', 'Báo giá (2026) 1.500.000đ', 'Hạng mục (1) 1.500.000.000đ', 'Chi 1.500.000đ, 250.000.000đ', 'Tiền $1.500.000', 'Chi: 100.000.000 đồng', 'Mục 3: 250 000 000 VND']) {
      expect(holdsContactDetail(title), title).toBe(false);
    }
  });

  it('keeps the round amounts of the review unflagged: a phone-length run that ends in 000000 and is dotted or has a currency mark, and any other length with dots or a currency mark', () => {
    for (const title of ['Chi 100.000.000 đồng', 'Báo giá 1.500.000.000đ', 'Báo giá 250 000 000 VND', 'Báo giá 1.500.000', 'Báo giá 100.000.000', 'Báo giá 5000000000đ', 'Báo giá 12.000.000.000 VND', 'Thanh toán 12.345.678đ', 'Chi 1.500.000 và 2.000.000', 'Báo giá 1 500 000 đ', 'Báo giá 901.000.000đ', '1.500.000.000đ', '250 000 000 VND', '1 500 000 đ']) {
      expect(holdsContactDetail(title), title).toBe(false);
    }
  });
});

// The gaps found by the round-5 security review of #8898 (#8958).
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

  it('reads a landline behind a word that names a phone number: sđt, sdt, hotline and tel, and đt, phone or thoại after a colon', () => {
    for (const title of ['Gọi SĐT: 38.221.234đ', 'Gọi sdt 38.221.234đ', 'Gọi đt: 38.221.234đ', 'Gọi Phone: 38.221.234đ', 'Điện thoại: 38.221.234đ', 'Gọi HOTLINE 38.221.234đ', 'Gọi TEL:38.221.234đ', 'Gọi (0236) 3.822.123đ']) {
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

  // The strings of the fresh-context review of this change.
  it('keeps a year range from hiding a landline: a phone context in front of it wins', () => {
    for (const title of [
      'Gọi +84 (28) 2012-2034',
      'Gọi 028: 2012-2034',
      'Gọi 028, 2012-2034',
      'Gọi +84 28: 2012-2034',
      'Gọi tel: 2012-2034',
      'Gọi +2012-2034',
      'Gọi +84: 2026-2027',
      'Hotline 1900-2045',
      'Hotline: 1900 - 2012',
      'sđt 2026-2027',
    ]) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
  });

  it('leaves slash dates, school years, document numbers, lists and amounts with a comma alone', () => {
    for (const title of [
      'Họp 15/12 - 20/12',
      'Họp 15/12-20/12',
      'Họp 8/12 - 15/12',
      'Từ 15/12/2026-20/12/2026',
      '12/2026-01/2027',
      'Tháng 12/2026 - 1/2027',
      'Ngày 15/12,16/12,17/12',
      '10/12/2026,11/12/2026',
      'Ngày 05/12/2026 09:30',
      'Hạn 05/12/2026 09/30',
      'Họp 09:00 - 10:30',
      'Năm học 2026/2027',
      'Năm 2026,2027',
      'Kỳ 2025_2026',
      'Công văn số 1520/2026/BC',
      'Quyết định số 12345/2026/QĐ-UBND',
      'HĐ 0012/2026',
      'Lô 2026/001/0045',
      'Mã SP 12345_67890',
      'Mục 1,2,3,4,5,6,7',
      'Phòng 101,102,103',
      'Đơn hàng 1234,5678',
      'Size 100/200/300',
      'Thanh toán 1.500.000,50đ',
      'Báo giá 1,500,000.50 USD',
      'Doanh thu 1,234,567',
      'Doanh thu 12,345,678',
      'Tổng 123,456,789 VND',
      'Chi 1.500.000, 2.000.000đ',
    ]) {
      expect(holdsContactDetail(title), title).toBe(false);
    }
  });

  it('leaves an amount behind the short words đt and phone alone (đầu tư, đào tạo), and finds the forms with a colon', () => {
    for (const title of ['Ngân sách ĐT 150.000.000đ', 'Chi phí ĐT 12.500.000đ', 'Vốn đt 12.345.678đ', 'Mua phone 25.990.000đ']) {
      expect(holdsContactDetail(title), title).toBe(false);
    }
  });

  it('finds a phone number joined by a separator with spaces around it, doubled, or less common, and a digit with a combining mark', () => {
    for (const title of [
      'Gọi 0901, 234, 567',
      'Gọi 0901 / 234 / 567',
      'Gọi 0901,,234,,567',
      'Gọi 0901//234//567',
      'Gọi 0901;234;567',
      'Gọi 0901|234|567',
      'Gọi 0901\u2019234\u2019567',
      'Gọi 0901*234*567',
      'Gọi 0901~234~567',
      'Gọi 0901#234#567',
      'Gọi 0901\\234\\567',
      'Gọi 0901\u3001234\u3001567',
      'Gọi 0901\u2022234\u2022567',
      'Gọi 0901\u2027234\u2027567',
      'Gọi 0901\u2219234\u2219567',
      'Gọi 0901\u22c5234\u22c5567',
      'Gọi 0901\u201a234\u201a567',
      'Gọi 090)(1234567',
      'Gọi 0901\u2768234\u2769567',
      'Gọi 0901\u27e8234567',
      'Gọi 0901\u0301234567',
      'Gọi 84,901,234,567',
    ]) {
      expect(holdsContactDetail(title), title).toBe(true);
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

  // The security review of #8987 (MEDIUM-A, MEDIUM-B, MEDIUM-C and the PO's decisions L2 to L5).
  it('leaves comma amounts of a billion or more, and lists of numbers that start with 0, alone (MEDIUM-A)', () => {
    for (const title of [
      'Ngân sách 2,000,000,000 đồng',
      'Chi 1,050,000,000',
      'Chi 3,005,000,000đ',
      'Chi 125,000,000,000 đồng',
      'Chi 10,000,000/12,000,000',
      'Trực ca 08/12, 09/12, 10/12',
      'Phòng 01, 02, 03, 04, 05 tầng 3',
      'Mã 0901,0902,0903',
      'Tỷ lệ 0,05/0,10/0,15',
    ]) {
      expect(holdsContactDetail(title), title).toBe(false);
    }
  });

  it('does not let a made-up date shape hide a phone number: only a real date in whole groups does (MEDIUM-B)', () => {
    for (const title of ['Gọi 0912/34/5678', 'Gọi 09/12/345678', 'Gọi 0912/3/4/5678', 'Gọi 0912,34/56/7890']) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
    for (const title of ['Trực 05/12/2026, 06/12/2026', 'Hạn 2026/12/05, 2026/12/08']) {
      expect(holdsContactDetail(title), title).toBe(false);
    }
  });

  it('finds a bare domain with anything that is no letter or digit around it, or a colon in front (MEDIUM-C)', () => {
    for (const title of ['Web:evil.pro', 'Link:evil.pro', '*evil.pro*', '`evil.pro`', '\u300cevil.pro\u300d', '\u3010evil.pro\u3011', 'evil.pro\u3001', '\u2192evil.pro', '/evil.pro', '@evil.pro', '|evil.pro']) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
  });

  it('joins a landline of 8 digits behind a phone word, and reads a year range only when it runs forward by at most ten years (L2, L3)', () => {
    for (const title of ['Hotline 1900/6600', 'Gọi 3822/1234', 'Mã 1900-2045', 'Gọi 2012-2034', 'Năm 2012-2034', 'Năm 2027-2026', 'Năm 1990-2026']) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
    for (const title of ['Năm 2026-2027', 'Năm học 2025 - 2026', 'Giai đoạn 2020-2030']) {
      expect(holdsContactDetail(title), title).toBe(false);
    }
  });

  it('reads the look-alike hyphens, quotes and brackets between digit groups, and more common endings in any case (L4, L5)', () => {
    for (const title of [
      'Gọi 0901\u02d7234\u02d7567',
      'Gọi 0901\u301c234\u301c567',
      'Gọi 0901\u2e3a234\u2e3a567',
      'Gọi 0901\u300c234\u300d567',
      'Gọi 0901\u3010234\u3011567',
      'Gọi 0901\u300a234\u300b567',
      'Gọi 0901\u00ab234\u00bb567',
      'Gọi 0901\u201c234\u201d567',
      'Gọi 0901"234"567',
      'Vào Evil.SHOP',
      'Vào Evil.Store',
      'Vào Evil.DEV',
      'Vào Evil.AI',
      'Vào Evil.UK',
    ]) {
      expect(holdsContactDetail(title), title).toBe(true);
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

  // The re-review of #8987 at cee4de9ef (MEDIUM-D, MEDIUM-C2 and the PO's decisions L1, L3, L4, L7).
  it('finds a phone number of five groups, and one behind other numbers, whatever follows it (MEDIUM-D, L3)', () => {
    for (const title of [
      '+84 912/34/56/78',
      'Gọi +84 912/34/56/78',
      '(+84) 912/34/56/78',
      '+84,912,34,56,78',
      '+84 91,234,56,78',
      '028/38/22/12/34',
      '(028) 38/22/12/34',
      'Gọi 09,12,34,56,78',
      'Gọi 09|12|34|56|78',
      'Gọi 0912,345,678,1,2',
      'Gọi 0912,345,678, 2, 3 lần',
      'Tổ 3, 091,234,5678',
      'Hotline: 1900,1234',
    ]) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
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

  it('counts gọi as a weak phone word: a phone behind it, but no amount, date or kêu gọi (L1)', () => {
    for (const title of ['gọi 2026/2027', 'Gọi 3822/1234', 'Gọi 0912,34/56/7890']) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
    for (const title of [
      'Kêu gọi 500.000.000 đồng',
      'kêu gọi 1,500,000,000 đồng',
      'kêu gọi 15.000.000 USD',
      'Gọi 1.500.000đ',
      'Gọi 1,500,000,000 đồng',
      'Gọi 08/12, 09/12',
      'Gọi 12/2026, 01/2027',
      'Goi 1.500.000d/thang',
      'Gói 3822/1234',
    ]) {
      expect(holdsContactDetail(title), title).toBe(false);
    }
  });

  it('judges the groups beside a date on their own, and lists of day and month pairs stay clean (L4, L7)', () => {
    for (const title of ['Gọi 09/12/2034/56', 'Gọi 09/12/2034 56']) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
    for (const title of ['Ngày 08/12; 09/12; 10/12', 'Lớp 06/1, 06/2, 06/3', 'Ngày 05/12/2026 09:30', 'Hạn 05/12/2026 09/30']) {
      expect(holdsContactDetail(title), title).toBe(false);
    }
  });

  it('allows a school year or a plan period, and not a span of more than ten years or a backward one (L3, L7)', () => {
    for (const title of ['Năm học 2026-2027', 'Giai đoạn 2020-2030']) expect(holdsContactDetail(title), title).toBe(false);
    for (const title of ['Năm 2026-2037', 'Năm 2027-2026']) expect(holdsContactDetail(title), title).toBe(true);
  });

  it('the prep scrubber fails closed on a five-group phone number and a domain glued to a word, and keeps what is no contact detail', () => {
    for (const line of ['+84 912/34/56/78 nhé', 'Gọi 09,12,34,56,78', 'Web(evil.pro) xem']) expect(scrubContactDetails(line, 200), line).toBe('');
    for (const line of ['Họp tại TP.HCM, Q.3', 'Sửa Next.js và node.js', 'Lớp 06/1, 06/2, 06/3']) expect(scrubContactDetails(line, 200), line).toBe(line);
  });

  // The third-round re-review of #8987 at 0cf2bfa3b (MEDIUM-1 to MEDIUM-3, L-a, L-b).
  it('finds a phone number written like a date: a pair of day and month followed by more groups is no date (MEDIUM-1)', () => {
    for (const title of ['09/12/345678', 'Anh Nam 09/12/345678', 'Liên hệ 09/12/345/678', 'Zalo 09/12/3456/78', 'Liên hệ 09/12 34,5678', 'Zalo 03/12, 345 678', 'Zalo 09.12/345/678']) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
    for (const title of ['Ngày 08/12; 09/12; 10/12', 'Lớp 06/1, 06/2, 06/3', 'Hạn 05/12/2026 09/30', 'Ngày 05/12/2026 09:30']) {
      expect(holdsContactDetail(title), title).toBe(false);
    }
  });

  it('does not let a currency word after the weak gọi exempt a phone shape: a 0 or 84 start, a 4+4 landline, 1900 or 1800 (MEDIUM-2)', () => {
    for (const title of [
      'Gọi 0912,345,678 k',
      'Gọi 0912/345/678 k được thì nhắn',
      'Gọi 0912 / 345 / 678 k',
      'Gọi: 0912,345,678 k',
      'Gọi 0283,822,1234 k',
      'Gọi 028/3822/1234 triệu',
      'Gọi 0912,345,678 đ',
      'Gọi 3822/1234 k',
      'Gọi 1900/6600 k',
    ]) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
    for (const title of ['Gọi 1,500,000,000 đồng', 'Gọi 15,000,000 k', 'Gọi 2,500,000 triệu']) expect(holdsContactDetail(title), title).toBe(false);
  });

  it('keeps k, triệu and tỷ out of the currency words of a landline amount check (MEDIUM-3)', () => {
    for (const title of ['38.221.234 k nghe máy', 'Số máy bàn 38.221.234 k', 'Gọi 38.221.234 k nghe', 'Gọi 9.123.456 k', 'anh Nam 38.221.234 triệu']) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
  });

  it('judges both the token as written and its NFKC form for a domain (L-a)', () => {
    for (const title of ['Mua tại shopee.vn\u2122', 'evil.pro\u2120', 'evil.pro\u2121', 'evil.pro\u24b6']) {
      expect(holdsContactDetail(title), title).toBe(true);
    }
  });

  it('reads a spaced comma as a thousands separator when every group after it has three digits (L-b)', () => {
    for (const title of ['Chi 2, 000, 000, 000 đồng', 'Số tiền 1, 050, 000, 000 đồng', 'Tổng 3, 005, 000, 000đ', 'Giá 2 , 000 , 000 , 000']) {
      expect(holdsContactDetail(title), title).toBe(false);
    }
    for (const title of ['0912, 345, 678', 'Gọi 0912, 345, 678', 'Tổ 3, 091,234,5678']) expect(holdsContactDetail(title), title).toBe(true);
  });

  // HIGH-1 and LOW-2 of the fourth-round re-review of #8987.
  // The unit project (vitest.config.ts) sets no testTimeout, so vitest's default of 5 s applies, and the tests below run several large inputs one after another: on a busy shard the total can pass 5 s although the time bounds in the
  // tests still hold. Each has its own limit of 60 s, as in #9173; the time bounds in the tests decide whether the scrub is linear.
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
  }, 60_000);

  it('a list of three-digit groups with a spaced comma is no phone number (LOW-1)', () => {
    for (const title of ['Tổ 3, 091, 234, 567', 'Zalo 1, 012, 345, 678', 'Mã 2,012,203,400']) expect(holdsContactDetail(title), title).toBe(false);
  });

  it('the prep scrubber judges the line as written and in its NFKC form (LOW-2)', () => {
    for (const line of ['Mua tại shopee.vn\u2122', 'Xem evil.pro\u2120', 'Web(evil.pro\u2122)']) expect(scrubContactDetails(line, 200), line).toBe('');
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
  }, 60_000);

  it('stays linear on long runs of the new separators and invisible characters', () => {
    const started = Date.now();
    for (const text of ['1,'.repeat(5000), '1/'.repeat(5000), '\u034f'.repeat(50_000) + '1', '1\u2800'.repeat(20_000), 's'.repeat(50_000) + ' 1.500.000']) holdsContactDetail(text);
    expect(Date.now() - started).toBeLessThan(2000);
  }, 60_000);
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
  }, 60_000);

  it('still strips a phone run that follows or precedes such a run', () => {
    expect(scrubContactDetails('((((( x 0901 234 567 Họp', 100)).toBe('((((( x Họp');
    expect(scrubContactDetails('Gọi 0901 234 567 ((((( Họp', 100)).toBe('Gọi ((((( Họp');
  });
});

describe('holdsContactDetail: amounts, tax codes, barcodes and codes (#9067)', () => {
  it('reads a dotted amount that starts with neither 0 nor 84 and has a currency word after it as an amount', () => {
    for (const text of ['Tổng 987.654.321 đ', 'Tổng 987.654.321 VND', 'Tổng 987.654.321 đồng', 'Công nợ 210.500.000 đ', 'Tổng 123.456.789.012 USD']) expect(holdsContactDetail(text), text).toBe(false);
  });

  it('still finds the same shapes that are phone shapes: 0 or 84 first, 1900 or 1800 first, no currency, k, no separators, a phone word in front', () => {
    for (const text of [
      'Tổng 987.654.321',
      '987.654.321 k',
      '38.221.234 k nghe máy',
      'Tổng 901234567đ',
      'Tổng 0987.654.321 đ',
      'Tổng 084.123.456 đ',
      'Tổng 84.901.234.567 đ',
      'Tổng 1.900.123.456 đ',
      'Tổng 1.800.123.456 đ',
      'Gọi 987.654.321 đ',
      'Tel 987.654.321 đ',
      'Hotline: 987.654.321 đ',
    ]) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('clears a 10 digit tax code, or 10 digits, a dash and 3 digits, right behind MST, MSDN or the words for tax code', () => {
    for (const text of ['MST 0312345678', 'MST: 0312345678', 'mst:0312345678', 'Mã số thuế: 0312345678-001', 'MSDN 0101234567', 'mã số doanh nghiệp 0101234567', 'Công ty ABC, MST 0312345678, quận 3']) expect(holdsContactDetail(text), text).toBe(false);
  });

  it('keeps a person-bound number flagged: CCCD, BHXH and bank account numbers are personal data (Decree 13/2023)', () => {
    for (const text of ['CCCD 079123456789', 'CMND 079123456', 'BHXH 7912345671', 'Mã số BHXH 7912345671', 'STK 0123456789012', 'Số tài khoản 1903 4567 8901', 'Số tài khoản: 9704 1234 5678 9012']) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('keeps a tax code flagged when words stand between the label and the number, or when the label is a part of a word', () => {
    for (const text of ['Mã số thuế công ty 0312345678', 'MST chi nhánh 0312345678-001', 'XMST 0312345678', 'MST 03123456789', 'MST 0312345678-0011']) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('clears a 13 digit barcode that starts with neither 0 nor 84 behind mã vạch, barcode or EAN, and nothing else', () => {
    for (const text of ['Mã vạch 8935001234562', 'Barcode: 8935001234562', 'EAN 8935001234562']) expect(holdsContactDetail(text), text).toBe(false);
    for (const text of ['SKU 8935001234562', 'Mã vạch 8935001234567', 'Mã vạch 0935001234567', 'Mã vạch 8435001234567', 'Mã vạch 893500123456', 'Mã vạch 89350012345678']) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('reads digits glued to capital ASCII letters, or joined to them by one dash, as a code, unless the letters name a phone', () => {
    for (const text of ['GHN1234567890', 'SN20261205001', 'DH-2026-001245', 'HD-0001234567', 'Mã GHN-1234567890', 'Báo giá BG-202612-0034 có hiệu lực']) expect(holdsContactDetail(text), text).toBe(false);
    for (const text of ['SĐT0912345678', 'Zalo0912345678', 'ZALO0912345678', 'HOTLINE0912345678', 'TEL-0912345678', 'LH0912345678', 'ĐT-0912345678', 'PHONE0912345678']) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('reads a glued code as a phone number when its first digit group looks like one (second review of #9068, PO)', () => {
    for (const text of ['SN0912345678', 'A0912345678', 'GHN0912345678', 'A84912345678', 'X-0912345678', 'DH-0912345678']) expect(holdsContactDetail(text), text).toBe(true);
    for (const text of ['HD-0001234567', 'GHN1234567890', 'SN20261205001']) expect(holdsContactDetail(text), text).toBe(false);
  });

  it('never reads lower case or Vietnamese letters, or more than 8 letters, glued to digits as a code', () => {
    for (const text of ['Liên hệ0912345678', 'lh0912345678', 'sn0912345678', 'Gọi tôi0912345678', 'abcDH0912345678', 'ÀDH0912345678', 'ABCDEFGHI0912345678', 'Dh0912345678']) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('reads a code as the digits glued to its prefix only: no second number after a space, dot or dash, in any spelling (review of #9068)', () => {
    for (const text of [
      'DH1 0912345678', 'A1 0912 345 678', 'Ghi chú X0 0912345678 nhé', 'DH-2026 0912345678', 'DH-2026-0912-345-678', 'DH-0912-345-678', 'DH-2026-0912-345678', 'DH-84-912-345-678', 'AB12-0912.345.678', 'DH1.0912.345.678',
      'DH1 84 912 345 678', 'DH0912345678 0987654321', 'DH12 ０９１２３４５６７８',
    ]) expect(holdsContactDetail(text), text).toBe(true);
    for (const text of ['DH-2026-001245 xong', 'DH-2026-001245-7', 'GHN1234567890 giao']) expect(holdsContactDetail(text), text).toBe(false);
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

  it('keeps a code flagged when a dash group after the first is a phone number, when a short number stands between the phone word and the code, and when a short phone word ends or starts the prefix (third review of #9068)', () => {
    for (const text of ['DH-2026-0912345678', 'DH-1-0912345678', 'Zalo 1 A0912345678', 'Zalo 12 A0912345678', 'Zalo #1: A0912345678', 'Zalo 1 912.345.678 đ']) expect(holdsContactDetail(text), text).toBe(true);
    for (const text of ['XLH0912345678', 'XDT0912345678', 'XZL0912345678', 'XHL0912345678', 'HEX0912345678']) expect(holdsContactDetail(text), text).toBe(true);
    for (const text of ['HD-0001234567', 'Đơn 12 GHN1234567890 đã giao', 'Số 2026 DH-2026-001245']) expect(holdsContactDetail(text), text).toBe(false);
  });

  it('keeps an amount flagged behind a phone word of any kind, with or without a colon', () => {
    for (const text of ['Zalo 912.345.678 đ', 'LH 912.345.678 đ', 'Liên hệ 912.345.678đ', 'ĐT 912.345.678 đ', 'Sms: 912.345.678 đ', 'Zalo (912.345.678 đ)', 'Zalo/912.345.678 đ', 'Điện thoại 912.345.678 đ']) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('stays linear on hostile runs of codes, labels and amounts', () => {
    const started = Date.now();
    for (const text of ['A1 '.repeat(100000), 'AB-1 '.repeat(60000), '9'.repeat(300000), 'MST 0 '.repeat(50000), '987.654.321 đ '.repeat(20000), 'GHN123456789 '.repeat(20000), `DH-${'1-'.repeat(150000)}1`, `DH-${'0912-'.repeat(60000)}1`]) holdsContactDetail(text);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 60_000);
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

  it('adds the phone words FB, WA, ZA, DD, CELL, CONTACT, SKYPE, WECHAT, LINE, KAKAO, ALO, MOB, MOBI, NUM, PH, FONE and 3 letter words anywhere in a prefix', () => {
    for (const word of ['FB', 'WA', 'ZA', 'DD', 'CELL', 'CONTACT', 'SKYPE', 'WECHAT', 'LINE', 'KAKAO', 'ALO', 'MOB', 'MOBI', 'NUM', 'PH', 'FONE']) {
      expect(holdsContactDetail(`${word}0912345678`), word).toBe(true);
      expect(holdsContactDetail(`${word} A1234567890`), word).toBe(true);
    }
    for (const text of ['XTELX0912345678', 'XSDTX0912345678', 'XGOIX0912345678', 'XDTX0912345678', 'XSMSX0912345678']) expect(holdsContactDetail(text), text).toBe(true);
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
  }, 60_000);

  it('reads the unaccented labels of a personal number, and more phone spellings, as the PO decided (third round of #9068)', () => {
    for (const text of [
      'tai khoan VCB1234567890123', 'So tai khoan VCB1234567890123', 'so tk MST 0312345678', 'So TK MST 0312345678', 'can cuoc DH-2026-001245', 'căn cước DH-2026-001245', 'bao hiem xa hoi GHN1234567890', 'bảo hiểm xã hội GHN1234567890',
      'cccd MST 0312345678', 'cmnd MST 0312345678', 'bhxh MST 0312345678',
    ]) expect(holdsContactDetail(text), text).toBe(true);
    for (const text of [
      'Telephone MST 0312345678', 'telefon MST 0312345678', 'dien thoai MST 0312345678', 'DT MST 0312345678', 'Z A L O MST 0312345678', 'Z.A.L.O MST 0312345678', 's.đ.t MST 0312345678', 'Z a l o: GHN1234567890',
      'S D T 987.654.321 đ', 'T E L 987.654.321 đ',
    ]) expect(holdsContactDetail(text), text).toBe(true);
    for (const text of ['A B C D MST 0312345678', 'Bảo hiểm xe GHN1234567890', 'Căn hộ DH-2026-001245']) expect(holdsContactDetail(text), text).toBe(false);
  });

  it('stays linear on spaced letters and long label runs', () => {
    const started = Date.now();
    for (const text of ['a '.repeat(150000), 'a.'.repeat(150000), 'bảo hiểm xã '.repeat(30000), 'tai '.repeat(70000)]) holdsContactDetail(text);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 60_000);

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

  it('stays linear on look-alike letters, digits of other scripts and spelled-apart words', () => {
    // A code tail makes the loosening gate run (it is lazy: only a phone-shaped candidate run asks for it), so foldLower, spelledWord and asciiDigits are timed too.
    const tail = ' DH-2026-001245';
    const started = Date.now();
    for (const text of ['а'.repeat(300000), '٨'.repeat(300000), 'Z-'.repeat(150000), 'tg '.repeat(100000), 'Zаlo '.repeat(50000)]) holdsContactDetail(text + tail);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 60_000);

  it('keeps what dev flags flagged: a code next to a digit of another script, and a stray letter in front of a spelled-apart word (review of #9075)', () => {
    for (const text of ['٥/84 MST 0312345678', '84/٥ MST 0312345678', '١-028 MST 0312345678', 'Giá 987.654.321 đ ٥/84', 'x/Z A L O MST 0312345678', 'x-S.Đ.T MST 0312345678', 'a_Z.A.L.O 987.654.321 đ', 'Z A L O/x MST 0312345678', 'HD s t k_Z A L O 987.654.321đ']) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('reads more look-alike letters, capitals included, and spelled-apart words with a comma or a hyphenation point (review of #9075)', () => {
    for (const text of ['Ζalo MST 0312345678', 'PHOΝE MST 0312345678', 'HOTLIΝE MST 0312345678', 'PΗONE MST 0312345678', 'Ƶalo MST 0312345678', 'ᴢalo MST 0312345678', 'Zalօ MST 0312345678', 'Zɑlo MST 0312345678', 'SÐT MST 0312345678', 'Z‧A‧L‧O MST 0312345678', 'Z, A, L, O MST 0312345678']) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('finds a spelled-apart phone word behind any number of stray letters, and a 9 letter one (second review of #9075, Gemini)', () => {
    for (const text of ['a/b/c/d/e/f/C A L L MST 0312345678', 'a/b/c/d/e/f/g/T E L MST 0312345678', 'q/w/x/y/u/i/v/F A X MST 0312345678', 'm/n/q/r/u/v/w/S M S 987.654.321 đ', 'a/b/c/d/e/Z A L O MST 0312345678', 'm-e-s-s-e-n-g-e-r MST 0312345678', 'd i e n t h o a i MST 0312345678', 't.e.l.e.p.h.o.n.e MST 0312345678', `${'a/'.repeat(40)}Z A L O MST 0312345678`]) expect(holdsContactDetail(text), text).toBe(true);
  });

  it('stays linear on one very long run of spelled-apart letters', () => {
    const tail = ' DH-2026-001245'; // a candidate run, so the gate runs
    const started = Date.now();
    for (const text of ['a '.repeat(80000), 'a,'.repeat(80000), 'a/b '.repeat(40000), `${'a '.repeat(60000)}bb`, 'a b '.repeat(30000) + 'Zalo']) holdsContactDetail(text + tail);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 60_000);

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
  }, 60_000);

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

  it('reads parenthesised, full-stop, circled and dingbat digits and CJK numerals as digits, in detection and scrub (#9108)', () => {
    for (const text of ['Gọi ⑴⑵⑶⑷⑸⑹⑺⑻⑼', 'Gọi ⒈⒉⒊⒋⒌⒍⒎⒏⒐', 'Gọi ⓪❶❷❸❹❺❻❼❽❾', 'Gọi ➀➁➂➃➄➅➆➇➈', 'Gọi ➊➋➌➍➎➏➐➑➒', 'Gọi 〇九一二三四五六七八', 'Zalo 零九一二三四五六七八', 'Gọi ⓪⑨①②③④⑤⑥⑦⑧', 'Gọi 〇九一 二三四 五六七八']) {
      expect(holdsContactDetail(text), text).toBe(true);
      const scrubbed = scrubContactDetails(text, 200);
      expect(holdsContactDetail(scrubbed), scrubbed).toBe(false);
      expect(/[0-9]{7}/u.test(scrubbed), scrubbed).toBe(false);
    }
    expect(normaliseContactText('Gọi ⑴⑵⑶')).toBe('Gọi 123');
  });

  it('keeps an ordinary Chinese sentence and short numerals as they are (#9108)', () => {
    expect(scrubContactDetails('Chúng tôi 一个人 和 一二三', 100)).toBe('Chúng tôi 一个人 和 一二三');
    for (const text of ['我有一二三', 'Mã ② và ⑩ trang', 'Hợp đồng 一个人', 'Tầng ⑶ phòng ⑷']) expect(holdsContactDetail(text), text).toBe(false);
  });

  it('judges a label that ends in an accented letter with its marks off, and keeps an accented ending clean (#9066)', () => {
    for (const text of ['Xem eviĺ.com', 'Xem café.com', 'Xem bánhmì.vn', 'Xem ñ.com', 'Xem eviĺ.com'.normalize('NFD'), 'Xem café.com'.normalize('NFD'), 'Mở bánhmì.vn/x']) expect(holdsContactDetail(text), text).toBe(true);
    for (const text of ['xong.họp', 'anh.bình', 'ổn.định', 'lúc 9.30.sáng', 'TP.Hồ Chí Minh', 'Q.1, P.Bến Nghé']) expect(holdsContactDetail(text), text).toBe(false);
  });

  it('stays linear on numerals and accented labels, with a code tail so the gate runs (#9108, #9066)', () => {
    const tail = ' DH-2026-001245';
    const started = Date.now();
    for (const text of ['⑴'.repeat(100000), '〇九一'.repeat(60000), '一'.repeat(150000), 'é.'.repeat(100000), 'ñ.com '.repeat(40000), '❶ '.repeat(80000)]) {
      holdsContactDetail(text + tail);
      scrubContactDetails(text + tail, 300000);
    }
    expect(Date.now() - started).toBeLessThan(5000);
  }, 60_000);
});

describe('holdsContactDetail: a sign word glued to look-alikes or with a tone keeps the loosenings off (#9108)', () => {
  it('reads a swapped letter inside a longer token and a tone or horn on a long sign word as the sign', () => {
    for (const text of ['xZaIo MST 0312345678', 'ZaIoanh MST 0312345678', '4ZaIo MST 0312345678', 'x4ZaIo MST 0312345678', 'Z\u00e0lo MST 0312345678', 'Zal\u00f4 MST 0312345678', 'Zal\u01a1 nh\u00e9, 987.654.321 \u0111', 'Z\u00e0loAnh MST 0312345678', 'Hotl\u00ecne MST 0312345678', 'Vib\u00ear MST 0312345678']) {
      expect(holdsContactDetail(text), text).toBe(true);
    }
  });

  it('leaves ordinary words alone that the same reading could catch', () => {
    for (const text of ['H\u00e8 n\u00e0y iPhone MST 0312345678', 'G\u00f3i h\u00e0ng MST 0312345678', 'G\u1ecfi cu\u1ed1n, MST 0312345678', 'Gonzalo MST 0312345678', 'Mobifone MST 0312345678', 'Skyline MST 0312345678', 'Ph\u00f2ng h\u1ecdp, MST 0312345678']) {
      expect(holdsContactDetail(text), text).toBe(false);
    }
  });
});

describe('holdsContactDetail: numerals read as digits never hide what the digits of other scripts alone showed (#9108, review)', () => {
  it('judges the text with the digits of other scripts read as ASCII and the numerals left as written', () => {
    for (const text of ['\u0660\u0662\u0668-\u2776 DH-2026-001245', '\u0660\u0662\u0668/\u2776 DH-2026-001245', '\u0660\u0662\u0668-\u24ff DH-2026-001245', 'Ph\u00f2ng \u0660\u0662\u0668-\u2776 DH-2026-001245', '9\u0666\u0662 \u0668\u24881\u0665', '\u2776\u0660\u2460 05/12/2026', ' \u0111 \u0661\u24ff\u24ea\u0669 05/12/2026']) {
      expect(holdsContactDetail(text), text).toBe(true);
    }
    expect(scrubContactDetails('\u2776\u0660\u2460 05/12/2026', 300)).toBe('');
  });

  it('stays linear on a long run of dashes in a label that ends in an accented letter', () => {
    const started = Date.now();
    holdsContactDetail('Xem a' + '-'.repeat(100000) + '\u00e9.com DH-2026-001245');
    scrubContactDetails('Xem a' + '-'.repeat(100000) + '\u00e9.com DH-2026-001245', 300000);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 60_000);
});

describe('holdsContactDetail: a lone parenthesised numeral is a list marker (#9108, review)', () => {
  it('leaves ⑴ and ⒈ alone next to an amount, a year or a code, and reads a run of them as digits', () => {
    for (const text of ['⑴ 1.500.000đ', '⑴ 100.000đ ⑵ 200.000đ ⑶ 300.000đ', 'Kế hoạch: ⑴ 2025 ⑵ 2026 ⑶ 2027', 'Năm ⑴ 2025 - ⑵ 2026', '⑴ 2026-2027 ⑵ 2027-2028', 'Đơn DH-2026-001245 ⑴', 'Giá ⑴ 50k ⑵ 60k', 'Lớp ⑴ 30 HS', 'Ngày ⑴⑵/⑴⑵/2026']) {
      expect(holdsContactDetail(text), text).toBe(false);
    }
    for (const text of ['Gọi ⑴⑵⑶⑷⑸⑹⑺⑻⑼', 'Gọi ⓪ ⑨ ⑴ ⑵ ⑶ ⑷ ⑸ ⑹ ⑺ ⑻', 'Gọi ⑼⑻⑺⑹⑸⑷⑶⑵⑴', 'Quy trình ⑴ ⑵ ⑶ ⑷ ⑸ ⑹ ⑺ ⑻ ⑼', 'Zalo ⓪⑨⑴②③④⑤⑥⑦⑧']) {
      expect(holdsContactDetail(text), text).toBe(true);
    }
  });
});

describe('holdsContactDetail: a combining mark inside a number or after its separator (#9117)', () => {
  it('finds a number with a mark between its digits or right after a separator, and scrubs it', () => {
    for (const text of ['0912 ́345 678', 'Gọi 0912 ̣345 678 nhé', '0912-́345-678', '09 ́12 34 ́56 78', '0912́.345̣.678', 'Zalo: 09́1234́56́78']) {
      expect(holdsContactDetail(text), text).toBe(true);
      const scrubbed = scrubContactDetails(text, 200);
      expect(/[0-9]{4}/u.test(scrubbed), scrubbed).toBe(false);
      expect(holdsContactDetail(scrubbed), scrubbed).toBe(false);
    }
    // The scrub also fails closed on the text as the old strip saw it (a mark left where it stands), so a number the marks hid is not just cut out: the whole text goes.
    expect(scrubContactDetails('Gọi 0912 \u0323345 678 nhé', 200)).toBe('');
  });

  it('finds a number with a mark after any separator or control character, not only the usual ones (PO review of #9119)', () => {
    for (const sep of ['\u3001', '\u30fb', '\u3002', '\u02d7', '\u301c', '\u2027', '\u2219', '\u201a', '\u2019', '<', '\u00ab', '"', '\u300c', '\u2768', '\u2e3a', '\u0001', '\u007f', '\u0085']) {
      const text = `0912${sep}\u0301345${sep}\u0301678`;
      expect(holdsContactDetail(text), JSON.stringify(text)).toBe(true);
      const scrubbed = scrubContactDetails(text, 200);
      expect(/[0-9]{4}/u.test(scrubbed), scrubbed).toBe(false);
      expect(holdsContactDetail(scrubbed), scrubbed).toBe(false);
    }
    expect(holdsContactDetail('G\u1ecdi 0912\u0001\u0301345\u0001678')).toBe(true);
  });

  it('still holds what the rule held before when a mark follows a separator of a list or a code (PO review of #9119)', () => {
    for (const text of ['H\u1ecdp T\u1ed5 3, \u0303091, 234, 567 nh\u00e9', 'DH-\u0300 2026\u031b-001245', 'H\u1ecdp tel: 509 12/34/56/78 nh\u00e9']) expect(holdsContactDetail(text), text).toBe(true);
    expect(scrubContactDetails('H\u1ecdp tel: 509 12/34/56/78 nh\u00e9', 200)).toBe('');
  });

  it('finds a chain behind a phone word with a mobile without its 0, a typo in the country code or glued short groups (PO list for #9117)', () => {
    for (const text of ['Zalo: 1.2.0912/345/678', 'Zalo 1-2-0912/345/678', 'Zalo 584/912/345/678', 'Zalo 5-09/12/34/56/78', 'Zalo 912/345/678', 'Zalo: 912/345/678', 'LH 912/345/678 nhé', 'Viber 912,345,678', 'Họp tel: 509 12/34/56/78 nhé']) {
      expect(holdsContactDetail(text), text).toBe(true);
      const scrubbed = scrubContactDetails(text, 200);
      expect(/[0-9]{3}/u.test(scrubbed), scrubbed).toBe(false);
      expect(holdsContactDetail(scrubbed), scrubbed).toBe(false);
    }
  });

  it('never takes a hold away that the first look had, whatever stands in front or behind (PO re-review of #9119)', () => {
    for (const text of [
      '1-09-12/345/678', '1.09.12/345/678', '1.09.345/0912', '1.09-678, 0912', 'Zalo 1-09-12/345/678', 'Nh\u1eafn 1-09-12/345/678 nh\u00e9',
      'Zalo 900/000/000, 0912/345/678', 'Zalo 900/000/000/0912/345/678', 'Zalo: 900/000/000; 0912/345/678', 'Zalo 345/000/000/0912', 'Zalo 345/000.000/345',
    ]) {
      expect(holdsContactDetail(text), text).toBe(true);
      expect(scrubContactDetails(text, 300), text).toBe('');
    }
  });

  it('empties a scrub that the old strip emptied, and keeps amounts and dates behind a phone word clean (PO re-review of #9119)', () => {
    for (const text of ['0912,\u030178,34/2345', '05/\u030178\u0301/84/1.912', 'Ghi ch\u00fa 091 \u030156,000,2345', 'Telegram: 1.2.0/05/\u03011\u0301/12 09/2026']) {
      expect(holdsContactDetail(text), text).toBe(true);
      expect(scrubContactDetails(text, 300), text).toBe('');
    }
    for (const text of [
      'Zalo 300/500/700\u0111', 'Zalo 750,850,950 \u0111\u1ed3ng', 'Zalo: 300/500/700 ngh\u00ecn', 'Zalo 500/700/900k', 'Zalo 300, 500, 700 ngh\u00ecn \u0111\u1ed3ng', 'zalo: 700_700)678 \u0111', 'Skype: 912 / 584/234 ngh\u00ecn',
      'Zalo 300,500,700,900', 'LH 05/06, 07/08, 09', 'Zalo 05/12/26, 15/12', 'LH 01/12/26, 15/12', 'Zalo 01/02/03/04/05', 'whatsapp 71900/2026', 'LH 72026/2026', 'Zalo 500;15/2026', 'LH 912/345/678/000',
    ]) expect(holdsContactDetail(text), text).toBe(false);
  });

  it('leaves amounts, lists and codes alone behind the same words, and a 9-digit number with no phone word', () => {
    for (const text of [
      'Zalo 1.000/2.000/3.000 đ', 'Zalo 50.000/100.000', 'Zalo Pay 2.000, 3.000, 5.000 đồng', 'LH 100200/300/400', 'Call 20240001/0002/0003', 'Zalo 2026/2027', 'Zalo 10/11/12/13/14', 'Zalo 101,102,103,104',
      'Zalo 7.000/8.000/9.000', 'Zalo 7.000/8.000/9.000 \u0111', 'Zalo 5.000/7.000/9.000.000', 'Zalo 3, 5, 7, 900, 000, 000', 'Zalo 5-09/12/2026', 'Gi\u00e1 li\u00ean h\u1ec7: 350/450/550 ngh\u00ecn', 'Li\u00ean h\u1ec7 300/500/700 \u0111', 'Line 35/789/1234', 'Call 551/234/567', 'num 551/234/567', 'fb 551/234/567',
      'Mã 912/345/678', 'Tổng 912/345/678 đ', 'Số 912/345/678', 'Phòng 584/912', 'Lô 5-09/12/34/56/78', 'Ngày 05-09-2026 lúc 12/34/56/78', 'Zalo 3-5 người, 912 345',
    ]) expect(holdsContactDetail(text), text).toBe(false);
  });

  it('scrubs a glued chain behind a phone word without leaving a readable number', () => {
    const scrubbed = scrubContactDetails('Tel: 50912/345/678', 200);
    expect(/[0-9]{3}/u.test(scrubbed), scrubbed).toBe(false);
    expect(holdsContactDetail(scrubbed), scrubbed).toBe(false);
  });

  it('scrubs a number behind a bare scheme word written with other punctuation, without leaving it readable (review of #9119)', () => {
    for (const pre of ['Tel\uff1a', 'TEL\uff1a', 'Tel\ufe55', 'tel:+', 'tel://', 'tel:/', 'Tel:-', '"Tel:"', '(Tel:)', 'Tel:,', 'Tel::', 'Tel:;', '*Tel:*', 'Tel:.']) {
      for (const number of ['912/345/678', '1900/6600']) {
        const text = `${pre} ${number}`;
        const scrubbed = scrubContactDetails(text, 200);
        expect(/[0-9]{3}/u.test(scrubbed), text).toBe(false);
        expect(holdsContactDetail(scrubbed), text).toBe(false);
      }
    }
  });

  it('removes a number and keeps the words around it, a bare scheme word included', () => {
    expect(scrubContactDetails('Tel 0912.345.678 xong', 200)).toBe('Tel xong');
    expect(scrubContactDetails('Gọi tel:0912345678 nhé', 200)).toBe('Gọi nhé');
  });

  it('leaves amounts and codes with a mark alone, and stays linear with a code tail', () => {
    for (const text of ['1.500.000́đ', 'Mã DH-2026-001245́', 'Tổng 2, 000, 000 đ']) expect(holdsContactDetail(text), text).toBe(holdsContactDetail(text.replace(/\p{M}/gu, '')));
    const started = Date.now();
    const tail = ' DH-2026-001245';
    for (const text of ['1́ '.repeat(100000), '1.́'.repeat(100000), '0́'.repeat(150000)]) {
      holdsContactDetail(text + tail);
      scrubContactDetails(text + tail, 300000);
    }
    expect(Date.now() - started).toBeLessThan(5000);
  }, 60_000);
});

describe('holdsContactDetail: any sign between the groups of a number, and near variants of the chain cases (#9140 parts 2 and 3)', () => {
  it('finds a number whose groups are joined by any character that is no letter, digit, mark, space, dot or dash', () => {
    for (const text of ['0912:345:678', '0912!345!678', '0912=345=678', '0912\u2215345\u2215678', '0912\u2044345\u2044678', 'G\u1ecdi 0912 ? 345 ? 678', '0912?345?678', '0912+345+678', '0912&345&678', '0912%345%678', '0912@345@678', '0912$345$678', '0912\u2192345\u2192678', 'Zalo 912:345:678', '0912 : 345 : 678', '0912::345::678']) {
      expect(holdsContactDetail(text), text).toBe(true);
      const scrubbed = scrubContactDetails(text, 200);
      expect(/[0-9]{3}/u.test(scrubbed), text).toBe(false);
      expect(holdsContactDetail(scrubbed), text).toBe(false);
    }
  });

  it('keeps times, dates, amounts, ratios and sums clean with the same signs', () => {
    for (const text of ['H\u1ecdp 09:30 ng\u00e0y 12/05', 'T\u1eeb 08:30 \u0111\u1ebfn 09:30', 'T\u1ec9 l\u1ec7 9:5:1', '\u0110i\u1ec3m 8:9:10', '12%+15%+20%', '2+2=4', 'Ph\u00f2ng 0912?', 'H\u1ea1n 15:00 h\u00f4m 12/05, m\u00e3 0123:45', 'S\u1ed1 0900:12:34 ghi ch\u00fa']) {
      expect(holdsContactDetail(text), text).toBe(false);
    }
  });

  it('leaves a clock time with a fraction of a second alone, in a sentence, a transcript cue or a video note (Codex review of #9148)', () => {
    for (const text of ['Ho\u00e0n t\u1ea5t l\u00fac 09:30:00.123', 'Xem l\u1ea1i \u0111o\u1ea1n 00:12:34.567 trong video', 'L\u00fac 08:15:30.500 h\u1ec7 th\u1ed1ng l\u1ed7i', '00:00:01.000 --> 00:00:04.000', '00:01:23,456 --> 00:01:25,789', 'L\u00fac 23:59:59.9']) {
      expect(holdsContactDetail(text), text).toBe(false);
      expect(scrubContactDetails(text, 100), text).toBe(text);
    }
    expect(holdsContactDetail('0912:345:678')).toBe(true);
    expect(holdsContactDetail('G\u1ecdi 09:30:00.123 0912345678')).toBe(true);
  });

  it('never holds less than the list of separators did, whatever sign is added next to it', () => {
    for (const text of ['\u0111\u1ed3ng 500+456 ? 12:1234 456/28 nh\u00e9', '0912/345/678 = 12:30', '0912,345,678 + 5%', '(028) 3822:1234']) {
      const withoutExtra = text.replace(/[:=+%?]/gu, ' ');
      if (holdsContactDetail(withoutExtra)) expect(holdsContactDetail(text), text).toBe(true);
    }
  });

  it('finds the chain behind a phone word with a mark or look-alike on the word, a filler word, a glued digit and short groups in front', () => {
    for (const text of ['Za\u0332lo 912/345/678', 'Z\u00e1lo 912/345/678', 'Z\u0430lo 912/345/678', 'ZAL\u00d4 912/345/678', 'Zalo em 912/345/678', 'Zalo c\u1ee7a ch\u1ecb 912/345/678', 'Zalo s\u1ed1 912/345/678', 'Viber em 584/912/345/678', 'Zalo5-09/12/34/56/78', 'Zalo 1.2.912/345/678', 'Zalo: 1.2.912/345/678', 'Zalo 1-2-912/345/678']) {
      expect(holdsContactDetail(text), text).toBe(true);
      const scrubbed = scrubContactDetails(text, 200);
      expect(/[0-9]{3}/u.test(scrubbed), text).toBe(false);
      expect(holdsContactDetail(scrubbed), text).toBe(false);
    }
  });

  it('leaves amounts, dates and lists alone behind the same words', () => {
    for (const text of ['Zalo 1.000/2.000/3.000 \u0111', 'Zalo 50.000/100.000', 'Zalo 300/500/700\u0111', 'Zalo em 300/500/700 ngh\u00ecn', 'Zalo em 1.2.3', 'Zalo c\u1ee7a ch\u1ecb 1.500.000\u0111', 'Zalo 05/12/26, 15/12', 'Zalo5 500/700/900k', 'M\u00e3 912/345/678', 'T\u1ed5ng 912/345/678 \u0111', 'Zalo 2026/2027', 'Zalo em \u0111i h\u1ecdp 912/345/678', 'Zalo 7.000/8.000/9.000']) {
      expect(holdsContactDetail(text), text).toBe(false);
    }
  });

  it('keeps what dev held where the normaliser makes the new sign or the word is glued to a digit (PO-line review of #9140)', () => {
    for (const text of [
      'Ph\u00f2ng 2/(84)28/3822', 'L\u00f4 5/(84)28/3822', '12/(84)09/2026', 'x 31(84)345/000', 'Gi\u00e1 09 1\u21555678/2026', '000\u2155912/2026 k',
      '5Zalo 912/345/678', 'Q1zalo 912/345/678', '2Viber: 584/912/345/678', '1zalo 5-09/12/34/56/78', 'Q1LH 900/100/200',
      'Telegram: 345, \u0301912/ 2026\u0301/ 09\u0323', 'x\u0332zalo \uff17\ud835\udfce \u0662\ud835\udfd0/\u06696 / \u0660\ud835\udfd6\u0e59-inbo\ud835\udfecx',
    ]) {
      expect(holdsContactDetail(text), text).toBe(true);
      expect(scrubContactDetails(text, 100), text).toBe(text === 'x 31(84)345/000' ? 'x /000' : '');
    }
  });

  it('stays linear on long chains of any sign, with a code tail', () => {
    const tail = ' DH-2026-001245';
    const started = Date.now();
    for (const text of ['1:'.repeat(50000), '0:9'.repeat(33000), '912!'.repeat(25000), '0 ? '.repeat(25000), 'Zalo em '.repeat(12000)]) {
      holdsContactDetail(text + tail);
      scrubContactDetails(text + tail, 300000);
    }
    expect(Date.now() - started).toBeLessThan(5000);
  }, 60_000);
});

describe('scrubContactDetails: numerals read as digits keep every fail-closed check of the other-script digit text (#9108, PO security review of #9115)', () => {
  it('returns nothing for a number that a Tel word and numerals or digits of other scripts hid', () => {
    for (const text of ['Tel: 0\u066924\u00b281\u2478', 'Tel: \u24ff\u30073-1\u3251  \u247d4\u2476 \u066000 nh\u00e9', 'tel:viber \u247b436\u2473\u2468\u00bd4 0312345678', 'Tel: \u247812345678', 'tel:viber \u247812/345/678', 'https://zalo.me \u247812/345/678']) {
      expect(scrubContactDetails(text, 100), text).toBe('');
    }
  });
});

describe('holdsContactDetail: more numerals read as digits (#9140, the LOW numerals of the review of #9115)', () => {
  it('reads double circled digits, circled ideographs, circled sans-serif zeros and CJK numerals mixed with ASCII digits', () => {
    for (const text of ['Gọi ⓵⓶⓷⓸⓹⓺⓻⓼⓽', 'Gọi ㊀㊁㊂㊃㊄㊅㊆㊇㊈', 'Gọi 〇九一2345678', 'Gọi 09一2345678', 'Zalo 0九一二3456789', 'Gọi 〇九一 2345678', 'Gọi 0912三四五六七八', 'Gọi ⓪⑨⓵⓶⓷⓸⓹⓺⓻']) {
      expect(holdsContactDetail(text), text).toBe(true);
      const scrubbed = scrubContactDetails(text, 200);
      expect(/[0-9]{4}/u.test(scrubbed), scrubbed).toBe(false);
      expect(holdsContactDetail(scrubbed), scrubbed).toBe(false);
    }
  });

  it('keeps what the reading without the new numerals held (PO review of #9149)', () => {
    for (const text of ['MST 2\u2469\u2792' + '15924\u3280 \u0111', 'xZaIo 60\ud83c\udd0b0\u247c/899 05/12/2026']) {
      expect(holdsContactDetail(text), text).toBe(true);
      expect(scrubContactDetails(text, 100), text).toBe('');
    }
    // the circled sans-serif zeros are 0, both of them
    expect(normaliseContactText('\ud83c\udd0b1')).toBe('01');
    expect(normaliseContactText('\ud83c\udd0c1')).toBe('01');
  });

  it('leaves ordinary Chinese text, short numerals and chapter numbers alone', () => {
    for (const text of ['Chúng tôi 一个人 和 一二三', '第3章', '2026年一月', '100一二', '我有一二三', 'Gọi 一二三', 'Chương 一, 2026', '1000万円']) expect(holdsContactDetail(text), text).toBe(false);
  });
});
