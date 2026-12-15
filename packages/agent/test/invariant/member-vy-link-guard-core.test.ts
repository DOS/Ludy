// SPDX-License-Identifier: AGPL-3.0-only
// The core security cases of the bare-domain link check that every member-Vy output shares (#8910, #8965, #8988, #9002, #9056), kept where the invariant suite runs them from the base branch (#9103), so that a
// pull request cannot loosen the check and its tests together: the bare domains, short links, IP addresses, digit labels and lone slashes a model could write, the full-width and ideographic dots, the invisible
// characters and combining marks that hide a domain, what the cited text may hold letter for letter, the abbreviations, figures and dates that stay, and the linear time on long runs, and `hasShownContact`, the entry point the meeting outputs call. Copied from
// link-guard.test.ts, which stays as it is. Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { hasShownContact } from '../../src/member-vy/meeting-grounding.ts';
import { inventsLink, linkGuardFor, looksLikeDomain, looksLikeIpv4, plainDots, slashWordIsLink, trimMarks } from '../../src/member-vy/link-guard.ts';

describe('looksLikeDomain', () => {
  it('finds a bare domain by its shape', () => {
    for (const word of ['goo.gl', 'goo.gl/abc', 'forms.gle/x', 'rb.gy/x', 'is.gd/x', 'shorturl.at/x', 'abc.app', 'abc.dev/x', 'sub.abc-def.app', 'GOO.GL', 'ABC.APP', 'Abc.App', 'TP.HCM']) {
      expect(looksLikeDomain(word), word).toBe(true);
    }
  });

  it('leaves figures, dates, a digit or a single letter after a dot, and plain words alone', () => {
    for (const word of ['Q.1', 'v.v.', 'P.12', '15.000.000', '1.5', '18.12', '5/3', 'xong', 'A.B.C', 'Q.7']) {
      expect(looksLikeDomain(word), word).toBe(false);
    }
  });
});

describe('looksLikeDomain: a label of digits only (#8965)', () => {
  it('finds a digits-only label before a top-level domain of two ASCII letters or more', () => {
    for (const word of ['360.cn', '115.app', '360.cn/x', '360.CN', 'sub.360.cn', '115.app:8080']) {
      expect(looksLikeDomain(word), word).toBe(true);
    }
  });

  it('leaves figures, dates, versions, a digit after the dot and a non-ASCII word after it alone', () => {
    for (const word of ['15.000.000', '15.000.000.000', '1.250.000.000', '1.5', '18.12', '28.11.2026', '2026.Họp', '10.ngày', 'Q.1', 'v.v.', '5/3', '0.5', 'v1.2']) {
      expect(looksLikeDomain(word), word).toBe(false);
    }
  });
});

describe('looksLikeIpv4 (#8965)', () => {
  it('finds a dotted IPv4 address, with a port, a path, a query or marks around it', () => {
    for (const word of ['1.2.3.4', '192.168.1.1:8080', '10.0.0.1/admin', '255.255.255.255', '0.0.0.0', '127.0.0.1:65535', '**1.2.3.4**', '`1.2.3.4`', '<1.2.3.4>', 'IP:1.2.3.4', '1.2.3.4?x=1', '1.2.3.4#a', '1.2.3.4,x', '1.2.3.4:080', '\u201C1.2.3.4\u201D', '1.2.3.4:', '1.2.3.4:80a', '1.2.3.4:0', '1.2.3.4:65536', 'host=1.2.3.4']) {
      expect(looksLikeIpv4(word), word).toBe(true);
    }
  });

  it('leaves a thousand-separated amount, a part over 255, a leading zero and a short or long dotted number alone', () => {
    for (const word of ['15.000.000.000', '1.250.000.000', '256.1.1.1', '1.2.3.256', '192.168.001.1', '1.2.3', '1.2.3.4.5', '1.5', '18.12', '5/3', '28.11.2026']) {
      expect(looksLikeIpv4(word), word).toBe(false);
    }
  });
});

describe('slashWordIsLink (#8988)', () => {
  it('lets a word with a slash through: and/or, km/h, OK/NG, Có/Không and the like', () => {
    for (const word of ['và/hoặc', 'and/or', 'km/h', 'OK/NG', 'Có/Không', 'chị/Hùng', 'kg/m2', 'Yes/No', 'A/B', 'docs/bao-gia', 'x/1234', '/']) {
      expect(slashWordIsLink(word), word).toBe(false);
    }
  });

  it('refuses a slash word that holds a dot, a colon, an @, 5 digits, a leading slash, a link mark or "go" first', () => {
    for (const word of ['goo.gl/x', 'abc.app/x', '1.2.3.4/x', '/admin', '//', '//evil', 'localhost:3000/x', 'x/12345678', 'go/link', 'GO/link', 'a/b@c', 'a\\b/c', 'a/b%20c', 'a/b=c', 'a/b#c', 'a/b&c', 'a/b~c', 'a/b?c']) {
      expect(slashWordIsLink(word), word).toBe(true);
    }
    expect(slashWordIsLink('goal/x')).toBe(false);
    // A lone slash between words is a separator (#9002).
    expect(inventsLink('Q&A / Hỏi đáp')).toBe(false);
    expect(inventsLink('Họp // Hỏi đáp')).toBe(true);
  });
});

describe('inventsLink: addresses and digit labels (#8965)', () => {
  it('refuses an IP address and a digits-only label before a top-level domain, unless the cited text holds the very same word', () => {
    for (const text of ['Mở 1.2.3.4 nhé', 'Vào 192.168.1.1:8080.', 'Vào 10.0.0.1/admin', 'Xem 360.cn', 'Xem 115.app.', 'Xem 360.cn/x', 'IP: **1.2.3.4**', 'Mở `1.2.3.4`', 'Mở <1.2.3.4>', 'Vào 1.2.3.4?x=1', 'Vào 1.2.3.4#a', 'Vào 1.2.3.4:080']) {
      expect(inventsLink(text), text).toBe(true);
    }
    expect(inventsLink('Mở **1.2.3.4** nhé', 'Máy chủ 1.2.3.4')).toBe(false);
    expect(inventsLink('Mở 1.2.3.4 nhé', 'Máy chủ 1.2.3.4')).toBe(false);
    expect(inventsLink('Xem 360.cn', 'Trang 360.cn')).toBe(false);
    expect(inventsLink('Xem 360.cn', 'Trang 360.CN')).toBe(true);
  });

  it('lets figures, dates, abbreviations and the short forms through', () => {
    expect(inventsLink('Tổng 15.000.000.000 đ, 1.250.000.000 đ và 15.000.000 đ, tỷ lệ 1.5, giờ 18.12, ngày 28.11.2026.')).toBe(false);
    expect(inventsLink('Họp tại TP.HCM, Q.1, v.v. hạn 5/3.')).toBe(false);
  });
});

describe('a lone slash (#9002)', () => {
  it('is a separator between two words, and a link when it follows a colon or another lone slash', () => {
    expect(inventsLink('Q&A / Hỏi đáp')).toBe(false);
    expect(inventsLink('Mua / Bán và A / B')).toBe(false);
    for (const text of ['https: / / evil', 'Xem https: / / evil . pro', 'Xem http: /evil', 'Xem https： / / evil', 'Xem / /evil', 'Xem ／／evil', 'Xem //evil', 'Xem / evil.pro', 'Xem /admin']) {
      expect(inventsLink(text), text).toBe(true);
    }
    // Whatever the cited text holds: a link written with spaces is no word a line copies.
    expect(inventsLink('Xem https: / / evil', 'Xem https: / / evil')).toBe(true);
  });
});

describe('linkGuardFor (#9002)', () => {
  const cases = ['Xem goo.gl/abc', 'Mở abc.app', 'Q&A / Hỏi đáp', 'Máy 1.2.3.4', 'TP.HCM và 15.000.000', 'Xem [x](abc.app)', 'Họp tuần', 'https: / / evil'];
  const cited = ['', 'Link: goo.gl/abc', 'abc.app 1.2.3.4', 'Xem [x](abc.app)'];

  it('answers as inventsLink does for every text and cited text', () => {
    for (const source of cited) {
      const guard = linkGuardFor(source);
      for (const text of cases) expect(guard(text), `${text} | ${source}`).toBe(inventsLink(text, source));
    }
    expect(linkGuardFor()('Mở abc.app')).toBe(true);
  });

  it('works out the cited side once: 2000 texts against a 60 KB cited text take milliseconds, not seconds', () => {
    const transcript = Array.from({ length: 1500 }, (_, i) => `Dòng ${i} bàn về giá, giao hàng và hợp đồng 12.${i % 90}`).join('\n').slice(0, 60_000);
    const started = Date.now();
    const guard = linkGuardFor(transcript);
    let refused = 0;
    for (let i = 0; i < 2000; i += 1) if (guard(i % 2 === 0 ? `Họp số ${i} về báo giá` : `Xem abc${i}.app`)) refused += 1;
    expect(refused).toBe(1000);
    // Rebuilding the cited side for each text took six seconds for these 2000; a generous bound.
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('inventsLink', () => {
  it('refuses the bare-domain links a model could write, a markdown link and a full-width or ideographic dot', () => {
    for (const text of ['Xem goo.gl/abc nhé', 'Điền forms.gle/x', 'Mở abc.app', 'Xem [xem](abc.app/x)', 'Xem goo。gl', 'Xem goo．gl', 'Xem abc․app', 'Xem /admin', 'Xem x/12345678', 'Xem go/link', 'Mở localhost:3000/x']) {
      expect(inventsLink(text), text).toBe(true);
    }
  });

  it('lets through what the cited text holds, letter for letter, and dates with slashes and abbreviations', () => {
    expect(inventsLink('Xem goo.gl/abc nhé', 'Link: goo.gl/abc')).toBe(false);
    expect(inventsLink('Xem goo.gl/abc nhé', 'Link: Goo.gl/abc')).toBe(true);
    expect(inventsLink('Xem [xem](abc.app/x)', 'Xem [xem](abc.app/x) đi')).toBe(false);
    expect(inventsLink('Hạn 5/3 và 05/03/2026 tại TP.HCM, Q.1, v.v.')).toBe(false);
    expect(inventsLink('Từ TP.ĐN đến TP.HCM, qua TP.HP và TP.CT, tp.hcm, Tp.Hcm.')).toBe(false);
    // "TP.HN" is not on the list (.hn is the country-code domain of Honduras): refused unless the cited text holds it.
    expect(inventsLink('Họp tại TP.HN.')).toBe(true);
    expect(inventsLink('Họp tại TP.HN.', 'Địa điểm: TP.HN')).toBe(false);
    // The abbreviations are compared after NFKC, so the full-width form is the same word.
    expect(inventsLink('Họp tại ＴＰ．ＨＣＭ.')).toBe(false);
    expect(inventsLink('Họp lúc 18.12 với 15.000.000 đ')).toBe(false);
    expect(inventsLink('Ghi rõ và/hoặc, and/or, km/h, OK/NG, Có/Không, chị/Hùng, kg/m2 và docs/bao-gia.')).toBe(false);
    expect(inventsLink('Tổng 15.000.000.000 và 1.2.3.4.5 và 256.1.1.1.')).toBe(false);
  });

  it('still finds a domain written in upper case, and a domain that only starts like an allowed abbreviation', () => {
    for (const text of ['Xem goo\u034F.gl', 'Xem goo\u2800.gl', 'Xem goo.\u200Bgl', 'Xem goo\u00AD.gl', 'Xem goo\uFE0F.gl', 'Xem goo\u3164.gl', 'Xem GOO.GL', 'Mở ABC.APP', 'Xem GOO.GL/ABC', 'Họp tại TP.HCM/abc', 'Xem tp.evil.com', 'Xem TP.HCM.vn', 'Xem Q.evil.com']) {
      expect(inventsLink(text), text).toBe(true);
    }
  });

  it('works on a long run of characters without taking long', () => {
    const started = Date.now();
    inventsLink(`${'a.'.repeat(20_000)}b ${'!'.repeat(50_000)} ${'x'.repeat(50_000)}`);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('a combining mark in a host name (#9056)', () => {
  // The marks have no precomposed form, so NFKC leaves them: U+0338 after "l" and "o", U+0301 after "0", U+20E3 after "c". A linkifier takes them into the host (IDNA maps it to an "xn--" domain).
  const FIVE = ['Xem evil\u0338.com', 'Xem evil\u0338.vn', 'Xem goo\u0338.gl', 'Mở 360\u0301.cn', 'Xem abc\u20e3.app'];

  it('finds a bare domain whose label before the dot ends in a combining mark', () => {
    for (const text of FIVE) expect(inventsLink(text), text).toBe(true);
    for (const word of ['evil\u0338.com', 'goo\u0338.gl', '360\u0301.cn', 'abc\u20e3.app', 'sub.evil\u0338.com/x']) expect(looksLikeDomain(word), word).toBe(true);
  });

  it('finds a mark after the first letter of the label after the dot, and in the middle of a digits-only label', () => {
    for (const word of ['goo.g\u0338l', 'abc.a\u0338pp', '360.c\u0338n', '3\u030160.cn']) expect(looksLikeDomain(word), word).toBe(true);
  });

  it('lets through what the cited text holds, letter for letter', () => {
    expect(inventsLink('Xem evil\u0338.com', 'Link: evil\u0338.com')).toBe(false);
    expect(inventsLink('Xem evil\u0338.com', 'Link: evil.com')).toBe(true);
  });

  it('leaves Vietnamese text with combining diacritics (NFD) and the names of the allow-list alone', () => {
    const nfd = 'Hồ Chí Minh'.normalize('NFD');
    expect(nfd).not.toBe('Hồ Chí Minh');
    for (const text of [nfd, `Họp tại ${nfd}, ${'Việt Nam'.normalize('NFD')}.`, 'Họp tại TP.HCM, Q.1, v.v.', `Gửi ${'Nguyễn Văn Á'.normalize('NFD')} trước 5/3 và 15.000.000 đ`]) {
      expect(inventsLink(text), text).toBe(false);
    }
  });

  it('works on 300,000 characters of marks without taking long', () => {
    const marks = '\u0338'.repeat(300_000);
    for (const text of [`a${marks}.com`, `1${'\u0301'.repeat(300_000)}.cn`, `a.${marks}`, `a\u0338.`.repeat(150_000), `${'a\u0338'.repeat(150_000)}`]) {
      const started = Date.now();
      inventsLink(text);
      expect(Date.now() - started).toBeLessThan(2000);
    }
  });
});

describe('plainDots and trimMarks', () => {
  it('makes the dots a browser reads as a dot plain, and trims the marks around a word', () => {
    expect(plainDots('goo。gl goo．gl abc․app abc﹒app goo｡gl')).toBe('goo.gl goo.gl abc.app abc.app goo.gl');
    // What a renderer ignores is taken out: the combining grapheme joiner, the Braille blank, a zero-width space, a soft hyphen, a variation selector, the Hangul filler.
    expect(plainDots('goo\u034F.gl goo\u2800.gl goo\u200B.gl goo\u00AD.gl goo\uFE0F.gl goo\u3164.gl')).toBe('goo.gl goo.gl goo.gl goo.gl goo.gl goo.gl');
    expect(trimMarks('("goo.gl/x"),')).toBe('goo.gl/x');
    expect(trimMarks('...')).toBe('');
  });
});

describe('hasShownContact and bare links (#8910)', () => {
  it('flags a bare-domain link and a markdown link, and stays quiet on abbreviations', () => {
    for (const text of ['Xem goo.gl/abc.', 'Điền forms.gle/x.', 'Mở abc.app.', 'Xem [xem](abc.app/x).', 'Xem goo。gl.', 'Xem GOO.GL.', 'Mở ABC.APP.']) {
      expect(hasShownContact(text), text).toBe(true);
    }
    for (const text of ['Họp tại TP.HCM, Q.1.', 'Chốt hạn 18/12 và 5/3.', 'Ngân sách 15.000.000 đ cho quý 4.']) {
      expect(hasShownContact(text), text).toBe(false);
    }
  });

  it('lets a link through when the cited text holds the same word', () => {
    expect(hasShownContact('Xem goo.gl/abc.', 'Tài liệu ở goo.gl/abc')).toBe(false);
    expect(hasShownContact('Xem goo.gl/xyz.', 'Tài liệu ở goo.gl/abc')).toBe(true);
  });
});
