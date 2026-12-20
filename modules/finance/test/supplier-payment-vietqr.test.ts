// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for supplier payment VietQR bank BIN resolution and deterministic transfer memo (#10711).
import { describe, expect, it } from 'vitest';
import { VIETQR_MEMO_PATTERN, buildVietQrPayload, vietQrForBank } from '@ludy/l10n-vn';
import {
  SUPPLIER_VIETQR_MEMO_PREFIX,
  buildSupplierPaymentVietQrMemo,
  isValidVietQrCrc,
  resolveSupplierBankForVietQr,
} from '../src/index.ts';

const PAYMENT_ID = '0194a3b2-c1d0-7000-8000-000000000001';

describe('resolveSupplierBankForVietQr', () => {
  it('resolves exact bank codes, short names, official Vietnamese names, and common prefixes to verified NAPAS BINs', () => {
    expect(resolveSupplierBankForVietQr('Vietcombank')).toEqual({ code: 'VCB', bin: '970436' });
    expect(resolveSupplierBankForVietQr('vcb')).toEqual({ code: 'VCB', bin: '970436' });
    expect(resolveSupplierBankForVietQr('Ngân hàng Vietcombank')).toEqual({ code: 'VCB', bin: '970436' });
    expect(resolveSupplierBankForVietQr('NH Vietcombank')).toEqual({ code: 'VCB', bin: '970436' });
    expect(resolveSupplierBankForVietQr('Ngân hàng Thương mại cổ phần Ngoại thương Việt Nam')).toEqual({ code: 'VCB', bin: '970436' });
    expect(resolveSupplierBankForVietQr('ACB')).toEqual({ code: 'ACB', bin: '970416' });
    expect(resolveSupplierBankForVietQr('Techcombank')).toEqual({ code: 'TCB', bin: '970407' });
    expect(resolveSupplierBankForVietQr('MB Bank')).toEqual({ code: 'MBB', bin: '970422' });
    expect(resolveSupplierBankForVietQr('Nam A Bank')).toEqual({ code: 'NAB', bin: '970428' });
    expect(resolveSupplierBankForVietQr('Co-opBank')).toEqual({ code: 'COOPBANK', bin: '970446' });
  });

  it('rejects banks without a verified transfer-supported NAPAS BIN and never substring-matches to another bank', () => {
    expect(resolveSupplierBankForVietQr('Cake by VPBank')).toBeNull();
    expect(resolveSupplierBankForVietQr('Ubank by VPBank')).toBeNull();
    expect(resolveSupplierBankForVietQr('Timo')).toBeNull();
    expect(resolveSupplierBankForVietQr('HSBC')).toBeNull();
    expect(resolveSupplierBankForVietQr('CIMB')).toBeNull();
    expect(resolveSupplierBankForVietQr('UOB')).toBeNull();
    expect(resolveSupplierBankForVietQr('Vietcombank Fake Branch')).toBeNull();
    expect(resolveSupplierBankForVietQr('Unknown Bank')).toBeNull();
    expect(resolveSupplierBankForVietQr('   ')).toBeNull();
  });
});

describe('buildSupplierPaymentVietQrMemo', () => {
  it('builds deterministic ASCII alphanumeric memos matching VIETQR_MEMO_PATTERN and preserving invoice numbers', () => {
    expect(SUPPLIER_VIETQR_MEMO_PREFIX).toBe('TTHD');

    const standard = buildSupplierPaymentVietQrMemo('0000123', PAYMENT_ID);
    expect(standard).toBe('TTHD0000123');
    expect(standard).toMatch(VIETQR_MEMO_PATTERN);
    expect(standard.toLowerCase().includes('0000123')).toBe(true);

    const punctuated = buildSupplierPaymentVietQrMemo('HD-2026/0045', PAYMENT_ID);
    expect(punctuated).toBe('TTHDHD20260045');
    expect(punctuated).toMatch(VIETQR_MEMO_PATTERN);

    const diacritics = buildSupplierPaymentVietQrMemo('HĐ-ĐB 009', PAYMENT_ID);
    expect(diacritics).toBe('TTHDHDB009');
    expect(diacritics).toMatch(VIETQR_MEMO_PATTERN);
  });

  it('compacts leading zeros and bounds long invoice numbers to 25 chars while keeping the trailing sequence', () => {
    const compacted = buildSupplierPaymentVietQrMemo('00000000001234567890123', PAYMENT_ID);
    expect(compacted).toBe('TTHD1234567890123');
    expect(compacted).toMatch(VIETQR_MEMO_PATTERN);

    const veryLong = buildSupplierPaymentVietQrMemo('INV2026SUPPLIER0001234567890', PAYMENT_ID);
    expect(veryLong).toHaveLength(25);
    expect(veryLong).toBe('TTHD26SUPPLIER0001234567890'.slice(0, 4) + 'INV2026SUPPLIER0001234567890'.slice(-21));
    expect(veryLong).toMatch(VIETQR_MEMO_PATTERN);
  });

  it('falls back deterministically to paymentId prefix when invoiceNumber is empty or non-alphanumeric', () => {
    const empty = buildSupplierPaymentVietQrMemo('', PAYMENT_ID);
    const symbols = buildSupplierPaymentVietQrMemo('---', PAYMENT_ID);
    expect(empty).toBe('TTHD0194A3B2C1D0');
    expect(symbols).toBe(empty);
    expect(empty).toMatch(VIETQR_MEMO_PATTERN);
  });

  it('produces valid EMVCo / NAPAS 247 payloads via vietQrForBank with valid CRC-16/CCITT-FALSE', () => {
    const bank = resolveSupplierBankForVietQr('Vietcombank');
    expect(bank).not.toBeNull();
    const memo = buildSupplierPaymentVietQrMemo('0000456', PAYMENT_ID);
    const payload = vietQrForBank(bank!.code, { accountNumber: '012345678901', amount: '1500000', memo });
    expect(payload).not.toBeNull();
    expect(payload).toBe(buildVietQrPayload({ bin: '970436', accountNumber: '012345678901', amount: '1500000', memo }));
    expect(isValidVietQrCrc(payload as string)).toBe(true);
    expect(payload).toContain('A000000727');
    expect(payload).toContain('QRIBFTTA');
    expect(payload).toContain('5303704');
    expect(payload).toContain('54071500000');
  });
});
