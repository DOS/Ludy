// SPDX-License-Identifier: AGPL-3.0-only
// The print view of a cash voucher (#6814), the parts that need no screen: which vouchers have a paper, the one list of signature lines, what the paper lists from the entry, and that the strings claim no form number.
import { describe, expect, it } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { PRINTABLE_VOUCHER_TYPES, SIGNATURE_KEYS, VOUCHER_SIGNATURES, isPrintableVoucherType, printedLines, voucherPrintState } from '../src/lib/voucher-print.ts';

describe('which vouchers have a paper', () => {
  it('is the phiếu thu and the phiếu chi, and not the bank credit or debit notes', () => {
    expect([...PRINTABLE_VOUCHER_TYPES]).toEqual(['cash_receipt', 'cash_payment']);
    expect(isPrintableVoucherType('cash_receipt')).toBe(true);
    expect(isPrintableVoucherType('cash_payment')).toBe(true);
    expect(isPrintableVoucherType('bank_credit')).toBe(false);
    expect(isPrintableVoucherType('bank_debit')).toBe(false);
  });

  it('says why there is no paper: no such voucher, a bank note, or nothing posted', () => {
    expect(voucherPrintState(null)).toBe('missing');
    expect(voucherPrintState(undefined)).toBe('missing');
    expect(voucherPrintState({ type: 'bank_credit', journalEntryId: 'e1' })).toBe('not_cash');
    expect(voucherPrintState({ type: 'cash_payment', journalEntryId: null })).toBe('not_posted');
    expect(voucherPrintState({ type: 'cash_receipt', journalEntryId: 'e1' })).toBe('ready');
  });
});

describe('the signature lines', () => {
  it('are one list per paper, in print order, of keys that both languages name', () => {
    expect(VOUCHER_SIGNATURES.cash_receipt).toEqual(['director', 'chiefAccountant', 'preparer', 'payer', 'cashier']);
    expect(VOUCHER_SIGNATURES.cash_payment).toEqual(['director', 'chiefAccountant', 'preparer', 'payee', 'cashier']);
    for (const keys of Object.values(VOUCHER_SIGNATURES)) {
      expect(new Set(keys).size).toBe(keys.length);
      for (const key of keys) {
        expect(SIGNATURE_KEYS as readonly string[]).toContain(key);
        expect(vi.vouchers.print.signatures[key], key).toBeTruthy();
        expect(en.vouchers.print.signatures[key], key).toBeTruthy();
      }
    }
    // Every name a language holds is used by a paper, so no line is left that nothing prints.
    const used = new Set(Object.values(VOUCHER_SIGNATURES).flat());
    expect([...SIGNATURE_KEYS].filter((k) => !used.has(k))).toEqual([]);
  });

  it('the payer signs the receipt and the payee signs the payment, never the other way', () => {
    expect(VOUCHER_SIGNATURES.cash_receipt).not.toContain('payee');
    expect(VOUCHER_SIGNATURES.cash_payment).not.toContain('payer');
  });
});

describe('printedLines', () => {
  const entry = {
    lines: [
      { lineNo: 2, accountCode: '131', accountName: 'Phải thu khách hàng', debit: '0.0000', credit: '1500000.0000' },
      { lineNo: 1, accountCode: '1111', accountName: 'Tiền mặt', debit: '1500000.0000', credit: '0' },
      { lineNo: 3, accountCode: '6422', accountName: '', debit: '0.50', credit: '0.00' },
    ],
  };

  it('lists every line in the order posted, an empty side left blank and not printed as a zero', () => {
    expect(printedLines(entry)).toEqual([
      { lineNo: 1, account: '1111 · Tiền mặt', debit: '1500000.0000', credit: null },
      { lineNo: 2, account: '131 · Phải thu khách hàng', debit: null, credit: '1500000.0000' },
      { lineNo: 3, account: '6422', debit: '0.50', credit: null },
    ]);
  });

  it('does not change the entry it is given', () => {
    const before = JSON.stringify(entry);
    printedLines(entry);
    expect(JSON.stringify(entry)).toBe(before);
  });
});

describe('the strings of the paper', () => {
  it('claim no form number and no circular: the text of forms 01-TT and 02-TT is a question on #61', () => {
    const everything = JSON.stringify([vi.vouchers.print, en.vouchers.print]);
    expect(everything).not.toMatch(/Mẫu số|Mau so|01-TT|02-TT|Thông tư|Circular/i);
  });

  it('are present in both languages with the same keys', () => {
    expect(Object.keys(en.vouchers.print).sort()).toEqual(Object.keys(vi.vouchers.print).sort());
    expect(Object.keys(en.vouchers.print.signatures).sort()).toEqual(Object.keys(vi.vouchers.print.signatures).sort());
  });
});
