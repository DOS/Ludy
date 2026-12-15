// SPDX-License-Identifier: AGPL-3.0-only
// The bare-domain link check shared by the member-Vy meeting outputs (#8910).
import { describe, expect, it } from 'vitest';
import { hasShownContact } from '../src/member-vy/meeting-grounding.ts';
import { inventsLink, looksLikeDomain, plainDots, trimMarks } from '../src/member-vy/link-guard.ts';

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

describe('inventsLink', () => {
  it('refuses the bare-domain links a model could write, a markdown link and a full-width or ideographic dot', () => {
    for (const text of ['Xem goo.gl/abc nhé', 'Điền forms.gle/x', 'Mở abc.app', 'Xem [xem](abc.app/x)', 'Xem goo。gl', 'Xem goo．gl', 'Xem abc․app', 'Xem docs/bao-gia']) {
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
