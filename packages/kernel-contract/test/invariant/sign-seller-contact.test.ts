// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant (#13177, Refs #13136): client/contract seller-contact URL sanitizers
// and strict allowlist sanitizer used on public eSign surfaces must accept only safe
// Vietnamese phone numbers, plain ASCII email addresses, canonical https://zalo.me/... URLs,
// and the five allowlisted contact fields.
// Self-contained: imports only vitest and the contract module under test.
import { describe, expect, it } from 'vitest';
import {
  safeSignMailtoHref,
  safeSignTelHref,
  safeSignZaloHref,
  sanitizeSignSellerContact,
  zSignSellerContact,
} from '../../src/sign.ts';

describe('invariant (#13177): eSign seller-contact URL sanitizers (#13136)', () => {
  it('allows only canonical ASCII digits in tel: hrefs and refuses unsafe inputs', () => {
    expect(safeSignTelHref('0912 345 678')).toBe('tel:0912345678');
    expect(safeSignTelHref('+84-912-345-678')).toBe('tel:+84912345678');
    expect(safeSignTelHref('(028) 3829.1234')).toBe('tel:02838291234');
    expect(safeSignTelHref('1900 1234')).toBe('tel:19001234');
    expect(safeSignTelHref('0912345678')).toBe('tel:0912345678');

    const refused: Array<string | null | undefined> = [
      null,
      undefined,
      '',
      '   ',
      '028 3829 1234 ext 12',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'tel:0912345678',
      '090\u00a0123\u00a04567',
      '\u200b0912345678',
      '0912\u2003345678',
      '0912\u0000345678',
      '0912\r\n345678',
      '0912\n345678',
      '0912\t345678',
      '0912\u001b345678',
      '0912345678\u007f',
      '0912+345678',
      '++84912345678',
      '12345',
      '1234567890123456',
      '\uff10\uff19\uff11\uff12\uff13\uff14\uff15\uff16\uff17\uff18',
    ];
    for (const input of refused) {
      expect(safeSignTelHref(input), String(input)).toBeNull();
    }
  });

  it('allows only plain ASCII emails in mailto: hrefs and blocks injection or homographs', () => {
    expect(safeSignMailtoHref('sales@hoamai.test')).toBe('mailto:sales@hoamai.test');
    expect(safeSignMailtoHref('ho.nguyen+sales@hoa-mai.com.test')).toBe(
      'mailto:ho.nguyen+sales@hoa-mai.com.test',
    );

    const refused: Array<string | null | undefined> = [
      null,
      undefined,
      '',
      '   ',
      'bad?bcc=attacker@example.com',
      'sales@hoamai.test?subject=x&bcc=evil@example.com',
      'sales@hoamai.test#frag',
      'bad..dot@hoamai.test',
      '.lead@hoamai.test',
      'trail.@hoamai.test',
      'bad@.hoamai.test',
      'bad@-hoamai.test',
      'bad@hoamai-.test',
      'bad@hoamai..test',
      'a@b@c.test',
      'sales@hoamai.test\r\nBcc: attacker@example.com',
      'sales@hoamai.test\nBcc: attacker@example.com',
      'sales@hoamai.test\u0000',
      'sales@hoamai.test\u007f',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'mailto:sales@hoamai.test',
      's\u0430les@hoamai.test',
      'sales@hoam\u0430i.test',
      'sales\u00a0@hoamai.test',
      'sales\u200b@hoamai.test',
      `${'a'.repeat(250)}@example.com`,
    ];
    for (const input of refused) {
      expect(safeSignMailtoHref(input), String(input)).toBeNull();
    }
  });

  it('canonicalizes only safe https://zalo.me/... paths or VN mobile numbers and refuses bypasses', () => {
    expect(safeSignZaloHref('0912345678')).toBe('https://zalo.me/0912345678');
    expect(safeSignZaloHref('+84987654321')).toBe('https://zalo.me/0987654321');
    expect(safeSignZaloHref('+84 35 123 4567')).toBe('https://zalo.me/0351234567');
    expect(safeSignZaloHref('056 123 4567')).toBe('https://zalo.me/0561234567');
    expect(safeSignZaloHref('078-123-4567')).toBe('https://zalo.me/0781234567');
    expect(safeSignZaloHref('089.123.4567')).toBe('https://zalo.me/0891234567');
    expect(safeSignZaloHref('https://zalo.me/hoamaishop')).toBe('https://zalo.me/hoamaishop');
    expect(safeSignZaloHref('HTTPS://ZALO.ME/HoaMai_2026')).toBe('https://zalo.me/HoaMai_2026');

    const refused: Array<string | null | undefined> = [
      null,
      undefined,
      '',
      '   ',
      'http://zalo.me/hoamaishop',
      '//zalo.me/hoamaishop',
      'https://zalo.me.evil.example/hoamaishop',
      'https://evilzalo.me/hoamaishop',
      'https://zalo.me@example.com/hoamaishop',
      'https://zalo.me\\@evil.example/hoamaishop',
      'https://user:pass@zalo.me/hoamaishop',
      'https://zalo.me:8443/hoamaishop',
      'https://zalo.me/hoamaishop?redirect=evil',
      'https://zalo.me/hoamaishop#evil',
      'https://zalo.me/../admin',
      'https://zalo.me/%2e%2e/admin',
      'https://zalo.me/hoa..mai',
      'https://zalo.me/a/b',
      'https://zalo.me/ab',
      'https://zalo.me/hoa%20mai',
      'https://zalo.me/hoa%2fadmin',
      'https://zalo.me/hoamai shop',
      'https://z\u0430lo.me/hoamaishop',
      'https://zalo.me/hoamai\u200bshop',
      'https://zalo.me\r\n/hoamaishop',
      'https://zalo.me/hoamaishop\u0000',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      '090\u00a0123\u00a04567',
      '02838291234',
      '84912345678',
    ];
    for (const input of refused) {
      expect(safeSignZaloHref(input), String(input)).toBeNull();
    }
  });

  it('drops internal/unknown keys, fails closed on unsafe fields, and matches zSignSellerContact', () => {
    const cleaned = sanitizeSignSellerContact(
      {
        name: 'Nguyen Minh',
        role: 'Quan ly kinh doanh',
        phone: '0912345678',
        email: 'minh@hoamai.test',
        internalNotes: 'SECRET_MARGIN_40',
        orgId: 'org-secret-id',
        accessToken: 'tok-secret',
        internalSecret: 'MUST_NEVER_LEAK',
      },
      'Fallback Org',
    );
    expect(cleaned).toEqual({
      name: 'Nguyen Minh',
      role: 'Quan ly kinh doanh',
      phone: '0912345678',
      zaloUrl: 'https://zalo.me/0912345678',
      email: 'minh@hoamai.test',
    });
    expect(Object.keys(cleaned!).sort()).toEqual(['email', 'name', 'phone', 'role', 'zaloUrl']);
    expect(zSignSellerContact.safeParse(cleaned).success).toBe(true);
    expect(zSignSellerContact.safeParse({ ...cleaned!, internalNotes: 'x' }).success).toBe(false);

    const parsedProto: unknown = JSON.parse(
      '{"phone":"0912345678","__proto__":{"polluted":true},"constructor":"bad","prototype":"bad"}',
    );
    const protoCleaned = sanitizeSignSellerContact(parsedProto);
    expect(protoCleaned).not.toBeNull();
    expect(Object.keys(protoCleaned!).sort()).toEqual(['email', 'name', 'phone', 'role', 'zaloUrl']);
    expect(Object.prototype.hasOwnProperty.call(protoCleaned!, '__proto__')).toBe(false);

    expect(sanitizeSignSellerContact({ phone: '0912345678', zaloUrl: '   ' })?.zaloUrl).toBe(
      'https://zalo.me/0912345678',
    );
    expect(sanitizeSignSellerContact({ phone: '0912345678', zaloUrl: 'https://evil.example/x' })?.zaloUrl).toBeNull();
    expect(sanitizeSignSellerContact({ phone: '0912345678', zaloUrl: 123 })?.zaloUrl).toBeNull();

    expect(sanitizeSignSellerContact({ name: 'Bad\r\nName', role: 'Bad\tRole', phone: '0912345678' }, 'Safe Org')).toEqual({
      name: 'Safe Org',
      role: null,
      phone: '0912345678',
      zaloUrl: 'https://zalo.me/0912345678',
      email: null,
    });

    const capped = sanitizeSignSellerContact({
      name: 'N'.repeat(150),
      role: 'R'.repeat(100),
      phone: '0912345678',
      email: `${'a'.repeat(250)}@example.com`,
    });
    expect(capped?.name?.length).toBe(120);
    expect(capped?.role?.length).toBe(80);
    expect(capped?.email).toBeNull();

    expect(sanitizeSignSellerContact({ name: 'Org Only' })).toBeNull();
    expect(sanitizeSignSellerContact({ name: 'Org Only' }, 'Fallback Org')).toBeNull();
    expect(sanitizeSignSellerContact(null, 'Org Only')).toBeNull();
    expect(sanitizeSignSellerContact(undefined)).toBeNull();
    expect(sanitizeSignSellerContact('0912345678')).toBeNull();
    expect(sanitizeSignSellerContact(123)).toBeNull();
    expect(sanitizeSignSellerContact(true)).toBeNull();
    expect(sanitizeSignSellerContact([])).toBeNull();
    expect(sanitizeSignSellerContact({ phone: '0912\u0000345678' })).toBeNull();
    expect(
      sanitizeSignSellerContact({ phone: 'javascript:alert(1)', email: 'bad?bcc=attacker@example.com' }),
    ).toBeNull();
  });
});
