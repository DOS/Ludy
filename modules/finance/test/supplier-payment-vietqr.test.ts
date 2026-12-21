// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for supplier payment VietQR bank BIN resolution, deterministic transfer memo, and bank-statement memo matching (#10711).
import { describe, expect, it } from 'vitest';
import { VIETQR_MEMO_PATTERN, buildVietQrPayload, vietQrForBank } from '@ludy/l10n-vn';
import {
  SUPPLIER_VIETQR_MEMO_PREFIX,
  buildSupplierPaymentVietQrMemo,
  isValidVietQrCrc,
  matchesSupplierPaymentMemo,
  resolveSupplierBankForVietQr,
} from '../src/index.ts';
import { supplierPaymentVietQrConfirmHandover } from '../src/supplier-payment-vietqr.ts';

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
    expect(resolveSupplierBankForVietQr('Ngân hàng MB Bank')).toEqual({ code: 'MBB', bin: '970422' });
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

describe('buildSupplierPaymentVietQrMemo and matchesSupplierPaymentMemo', () => {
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
    expect(diacritics).toBe('TTHDHDDB009');
    expect(diacritics).toMatch(VIETQR_MEMO_PATTERN);
  });

  it('compacts leading zeros and bounds long invoice numbers to 25 chars while keeping the trailing sequence', () => {
    const compacted = buildSupplierPaymentVietQrMemo('00000000001234567890123', PAYMENT_ID);
    expect(compacted).toBe('TTHD1234567890123');
    expect(compacted).toMatch(VIETQR_MEMO_PATTERN);

    const veryLong = buildSupplierPaymentVietQrMemo('INV2026SUPPLIER0001234567890', PAYMENT_ID);
    expect(veryLong).toHaveLength(25);
    expect(veryLong).toBe('TTHDSUPPLIER0001234567890');
    expect(veryLong).toMatch(VIETQR_MEMO_PATTERN);
  });

  it('falls back deterministically to paymentId prefix when invoiceNumber is empty or non-alphanumeric', () => {
    const empty = buildSupplierPaymentVietQrMemo('', PAYMENT_ID);
    const symbols = buildSupplierPaymentVietQrMemo('---', PAYMENT_ID);
    expect(empty).toBe('TTHD0194A3B2C1D0');
    expect(symbols).toBe(empty);
    expect(empty).toMatch(VIETQR_MEMO_PATTERN);
  });

  it('matches returning bank statement descriptions across verbatim, punctuated, and compacted VietQR memos with strict token boundaries', () => {
    expect(matchesSupplierPaymentMemo('IBFT TTHD0000123 FT2610', '0000123', PAYMENT_ID)).toBe(true);
    expect(matchesSupplierPaymentMemo('CT DI: TTHDHD20260045 NAPAS247', 'HD-2026/0045', PAYMENT_ID)).toBe(true);
    expect(matchesSupplierPaymentMemo('CK TTHDSUPPLIER0001234567890', 'INV2026SUPPLIER0001234567890', PAYMENT_ID)).toBe(true);
    expect(matchesSupplierPaymentMemo('Thanh toan hoa don HD-2026/0045', 'HD-2026/0045', PAYMENT_ID)).toBe(true);
    expect(matchesSupplierPaymentMemo('IBFT TTHDHDDB009', 'HĐ-ĐB 009', PAYMENT_ID)).toBe(true);
    // Raw invoice fallback folds Vietnamese diacritics on both invoiceNumber and description.
    expect(matchesSupplierPaymentMemo('Thanh toan hoa don HD-DB 009', 'HĐ-ĐB 009', PAYMENT_ID)).toBe(true);
    expect(matchesSupplierPaymentMemo('CK HOA DON 01 NCC', 'HÓA ĐƠN 01', PAYMENT_ID)).toBe(true);
    expect(matchesSupplierPaymentMemo('Thanh toán hóa đơn HĐ-ĐB 009', 'HD-DB 009', PAYMENT_ID)).toBe(true);
    // Punctuation-only invoice falls back to TTHD<paymentId> and never matches bare punctuation.
    expect(matchesSupplierPaymentMemo('IBFT TTHD0194A3B2C1D0', '---', PAYMENT_ID)).toBe(true);
    expect(matchesSupplierPaymentMemo('CK --- 123', '---', PAYMENT_ID)).toBe(false);
    // Strict non-alphanumeric boundary prevents a short memo from falsely matching a longer invoice memo.
    expect(matchesSupplierPaymentMemo('IBFT TTHD12345', '1', PAYMENT_ID)).toBe(false);
    expect(matchesSupplierPaymentMemo('IBFT TTHD12345', '123', PAYMENT_ID)).toBe(false);
    expect(matchesSupplierPaymentMemo('Chuyen khoan khac 999999', 'HD-2026/0045', PAYMENT_ID)).toBe(false);
  });

  it('declares R3 internal risk on supplierPaymentVietQrConfirmHandover for runtime MFA & agent-denial parity', () => {
    expect(supplierPaymentVietQrConfirmHandover.risk).toBe('R3');
    expect(supplierPaymentVietQrConfirmHandover.sideEffect).toBe('internal');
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
