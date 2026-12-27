// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { sanitizePublicOrderVietQr } from '../src/order-link.ts';
import { normalizePublicOrderUrl } from '../src/order-payment-ai.ts';

const VALID_TOKEN = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

describe('sanitizePublicOrderVietQr (#12303)', () => {
  it('builds a valid EMVCo VietQR payload for verified VND bank candidates with transferCode-only memo', () => {
    const qr = sanitizePublicOrderVietQr(
      {
        status: 'pending',
        transferCode: 'ldydhabcd2345',
        amount: '2200000.0000',
        currency: 'VND',
        candidates: [
          { bankCode: 'UNKNOWN_BANK', accountNumber: '0000' },
          { bankCode: 'VCB', accountNumber: '0071009998888' },
        ],
      },
      { currency: 'VND', total: '2200000', status: 'confirmed', paymentStatus: 'unpaid' },
    );
    expect(qr).not.toBeNull();
    expect(qr?.status).toBe('pending');
    expect(qr?.bankCode).toBe('VCB');
    expect(qr?.transferCode).toBe('LDYDHABCD2345');
    expect(qr?.amount).toBe('2200000');
    expect(qr?.qrData).toContain('LDYDHABCD2345');
  });

  it('fails closed on non-VND, mismatched amount, bad transferCode, cancelled order, or unverified bank BIN', () => {
    const raw = {
      status: 'pending',
      transferCode: 'LDYDHABCD2345',
      amount: '2200000',
      currency: 'VND',
      bankCode: 'VCB',
      accountNumber: '0071009998888',
    };
    expect(sanitizePublicOrderVietQr(raw, { currency: 'USD', total: '2200000', status: 'confirmed', paymentStatus: 'unpaid' })).toBeNull();
    expect(sanitizePublicOrderVietQr(raw, { currency: 'VND', total: '2000000', status: 'confirmed', paymentStatus: 'unpaid' })).toBeNull();
    expect(
      sanitizePublicOrderVietQr({ ...raw, transferCode: 'LDYQABCD2345' }, { currency: 'VND', total: '2200000', status: 'confirmed', paymentStatus: 'unpaid' }),
    ).toBeNull();
    expect(sanitizePublicOrderVietQr(raw, { currency: 'VND', total: '2200000', status: 'cancelled', paymentStatus: 'unpaid' })).toBeNull();
    expect(
      sanitizePublicOrderVietQr({ ...raw, bankCode: 'NO_SUCH_BIN' }, { currency: 'VND', total: '2200000', status: 'confirmed', paymentStatus: 'unpaid' }),
    ).toBeNull();
  });

  it('returns paid VietQR summary without qrData once paid', () => {
    const qr = sanitizePublicOrderVietQr(
      {
        status: 'paid',
        transferCode: 'LDYDHABCD2345',
        amount: '2200000',
        currency: 'VND',
        paidAt: '2026-12-15T10:00:00.000Z',
      },
      { currency: 'VND', total: '2200000', status: 'confirmed', paymentStatus: 'paid' },
    );
    expect(qr).toEqual({
      status: 'paid',
      transferCode: 'LDYDHABCD2345',
      amount: '2200000',
      currency: 'VND',
      bankCode: null,
      accountNumber: null,
      qrData: null,
      paidAt: '2026-12-15T10:00:00.000Z',
    });
  });
});

describe('normalizePublicOrderUrl (#12303)', () => {
  it('accepts valid relative and absolute /-/order#<token> URLs', () => {
    expect(normalizePublicOrderUrl(undefined)).toBeNull();
    expect(normalizePublicOrderUrl('')).toBeNull();
    expect(normalizePublicOrderUrl(`/-/order#${VALID_TOKEN}`)).toBe(`/-/order#${VALID_TOKEN}`);
    expect(normalizePublicOrderUrl(`https://app.ludy.vn/-/order#${VALID_TOKEN}`)).toBe(`https://app.ludy.vn/-/order#${VALID_TOKEN}`);
  });

  it('rejects arbitrary hosts/paths, query params, credentials, or malformed tokens', () => {
    for (const bad of [
      'https://evil.example/phish',
      `https://app.ludy.vn/-/order?token=${VALID_TOKEN}`,
      `https://user:pass@app.ludy.vn/-/order#${VALID_TOKEN}`,
      `javascript:alert(1)#${VALID_TOKEN}`,
      '/-/order#short',
      `https://app.ludy.vn/-/quote#${VALID_TOKEN}`,
    ]) {
      expect(() => normalizePublicOrderUrl(bad)).toThrow();
    }
  });
});
