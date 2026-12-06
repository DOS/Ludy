// Invoice check wording (issue #677): every code of INVOICE_CHECK_CODES reads in Vietnamese and English, a check
// written before #677 (no code) or with a code this SPA does not know keeps its stored sentence, and so does a known
// code whose parameters are missing.
import { describe, expect, it } from 'vitest';
import { INVOICE_CHECK_CODES, type Check } from '@ludy/kernel-contract';
import { translatorFor } from '../src/i18n/runtime.ts';
import { invoiceCheckMessage } from '../src/lib/invoice-checks.ts';

const PARAMS = { account: '1111', currency: 'USD', rate: '25450', lines: '1800000', subtotal: '1900000', taxCode: '0101234564', date: '2026-10-13', invoice: 'C26TAB/1234', amount: '1000000.5', count: '2', accounts: '334', threshold: '5000000', difference: '1', line: '3', previous: '****1234', current: '****9876', total: '9000000', usual: '1500000', item: 'Cước internet', percent: '40', ratio: '6.0' };
// (count, lines: the unclassified-lines check of #2091 names how many lines and which; `lines` is also the sum of the lines-sum check.)
const check = (code: string | undefined, params: Record<string, string> | null = PARAMS): Check => ({
  id: code?.split('.')[0] ?? 'x',
  status: 'warn',
  message: 'STORED',
  ...(code ? { code } : {}),
  ...(params ? { params } : {}),
});
const format = { money: (amount: string) => `<${amount}>`, date: (date: string) => `[${date}]` };

describe('invoice check wording', () => {
  for (const locale of ['vi', 'en'] as const) {
    it(`words every code in ${locale}, with its parameters`, () => {
      const t = translatorFor(locale);
      for (const code of INVOICE_CHECK_CODES) {
        const text = invoiceCheckMessage(check(code), t, format);
        expect(text, code).not.toBe('STORED');
        expect(text, code).not.toContain('invoiceChecks.');
        expect(text, code).not.toMatch(/\{\w+\}/);
      }
    });
  }

  for (const locale of ['vi', 'en'] as const) {
    it(`gives each code its own sentence in ${locale}`, () => {
      const t = translatorFor(locale);
      const seen = new Map<string, string>();
      for (const code of INVOICE_CHECK_CODES) {
        const text = invoiceCheckMessage(check(code), t, format);
        // A total that does not add up once read "Chữ ký số hợp lệ, đã xác minh" through a fallthrough in the switch.
        expect(seen.get(text), `${code} reads like ${seen.get(text)}`).toBeUndefined();
        seen.set(text, code);
      }
    });
  }

  it('fills the parameters, amounts and dates through their formatters', () => {
    const vi = translatorFor('vi');
    const en = translatorFor('en');
    expect(invoiceCheckMessage(check('lines_sum.mismatch'), vi, format)).toBe('Tổng các dòng (<1800000>) lệch tiền trước thuế (<1900000>)');
    expect(invoiceCheckMessage(check('seller_tax_code.checksum'), en, format)).toBe("The seller's tax code 0101234564 fails its check digit");
    expect(invoiceCheckMessage(check('buyer_tax_code.other'), vi, format)).toBe('MST người mua 0101234564 khác MST của tổ chức; kiểm tra trước khi duyệt');
    expect(invoiceCheckMessage(check('buyer_tax_code.other'), en, format)).toBe("The buyer's tax code 0101234564 does not match the organization's tax code; check before approving");
    expect(invoiceCheckMessage(check('buyer_tax_code.other', null), en, format)).toBe('STORED');
    expect(invoiceCheckMessage(check('currency.unsupported'), en, format)).toContain('USD');
    // The date goes through the date formatter (dd/mm/yyyy in the app, #1332).
    expect(invoiceCheckMessage(check('issue_date.ok'), vi, format)).toBe('Ngày lập [2026-10-13]');
    // #916: the kind of a correction is worded in the reader's language.
    expect(invoiceCheckMessage(check('related.replaces_missing'), vi, format)).toContain('Hóa đơn thay thế cho hóa đơn C26TAB/1234');
    // #2091: the unclassified-lines check names how many lines and which.
    expect(invoiceCheckMessage(check('accounts.unclassified', { count: '2', lines: '2, 3' }), en, format)).toBe('No account rule matched 2 line(s) (line 2, 3): choose their accounts before approving');
    expect(invoiceCheckMessage(check('accounts.unclassified', { count: '2', lines: '2, 3' }), vi, format)).toContain('Chưa phân loại 2 dòng (dòng 2, 3)');
    expect(invoiceCheckMessage(check('accounts.unclassified', null), en, format)).toBe('STORED');
    // #2235: the rounding warning names the line and the dong; one without them keeps its stored sentence.
    expect(invoiceCheckMessage(check('amount_scale.rounded', { amount: '10.4', difference: '1', line: '3' }), vi, format)).toContain('dòng 3 được điều chỉnh 1 đồng');
    expect(invoiceCheckMessage(check('amount_scale.rounded', { amount: '10.4', difference: '1', line: '3' }), en, format)).toContain('line 3 was adjusted by 1 dong');
    expect(invoiceCheckMessage(check('amount_scale.rounded', { amount: '10.4' }), en, format)).toBe('STORED');
    expect(invoiceCheckMessage(check('related.adjusts_missing'), en, format)).toMatch(/^Adjustment invoice for invoice C26TAB\/1234/);
    // #2419: the amount flag of a payment voucher says payments, in both directions.
    expect(invoiceCheckMessage(check('anomaly_amount.unusual', { ...PARAMS, subject: 'payment' }), en, format)).toContain('the payment of <9000000> is 6.0 times what this party is usually paid');
    expect(invoiceCheckMessage(check('anomaly_amount.unusual', { ...PARAMS, subject: 'payment', direction: 'low' }), vi, format)).toContain('số tiền chi <9000000> chỉ bằng 40% mức thường chi cho đối tượng này');
    expect(invoiceCheckMessage(check('anomaly_amount.unusual'), vi, format)).toContain('của nhà cung cấp này');
    // #2793: a plain payment voucher debiting a payroll payable while a pay-run payment is active names the account(s).
    expect(invoiceCheckMessage(check('anomaly_payroll.active_payment', { accounts: '334, 3383' }), vi, format)).toContain('tài khoản công nợ lương (334, 3383)');
    expect(invoiceCheckMessage(check('anomaly_payroll.active_payment', { accounts: '334, 3383' }), en, format)).toContain('payroll payable account 334, 3383');
    expect(invoiceCheckMessage(check('anomaly_payroll.active_payment', null), en, format)).toBe('STORED');
    // #6644: a cash payment voucher to a supplier or on 331/15x/6xx at or above the dated non-cash threshold.
    expect(invoiceCheckMessage(check('anomaly_cash.supplier_limit', { threshold: '5000000' }), vi, format)).toContain('<5000000>');
    expect(invoiceCheckMessage(check('anomaly_cash.supplier_limit', { threshold: '5000000' }), en, format)).toContain('<5000000>');
    expect(invoiceCheckMessage(check('anomaly_cash.supplier_limit', null), en, format)).toBe('STORED');
    // #6772: first invoice from a new seller, unverified signature, naming a bank account.
    expect(invoiceCheckMessage(check('anomaly_new_seller.unverified_bank', { current: '****9876' }), vi, format)).toContain('****9876');
    expect(invoiceCheckMessage(check('anomaly_new_seller.unverified_bank', { current: '****9876' }), en, format)).toContain('****9876');
    expect(invoiceCheckMessage(check('anomaly_new_seller.unverified_bank', null), en, format)).toBe('STORED');
  });

  it('keeps the stored sentence without a code, for an unknown code and when a parameter is missing', () => {
    const t = translatorFor('en');
    expect(invoiceCheckMessage(check(undefined), t, format)).toBe('STORED');
    expect(invoiceCheckMessage(check('signature.revoked'), t, format)).toBe('STORED');
    expect(invoiceCheckMessage(check('lines_sum.mismatch', { lines: '1' }), t, format)).toBe('STORED');
    expect(invoiceCheckMessage(check('issue_date.ok', null), t, format)).toBe('STORED');
    // A code without parameters needs none.
    expect(invoiceCheckMessage(check('duplicate.found', null), t, format)).toBe('This invoice is already in the Inbox or in the books');
  });
});
