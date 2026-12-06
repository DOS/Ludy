// SPDX-License-Identifier: AGPL-3.0-only
// The anomaly flags of a purchase invoice (#2380): each rule raises on a synthetic case and not on a normal one, a vendor
// with too little history raises nothing, and the sentences carry the figures a person needs and nothing more of an account
// number than its last four characters.
import { describe, expect, it } from 'vitest';
import { descriptionRuleText } from '@ludy/l10n-vn';
import { AMOUNT_MIN_HISTORY, amountCheck, anomalyChecks, anomalyPriceKey, bankAccountCheck, isPositiveAmount, maskBankAccount, newSellerCheck, normalizeBankAccount, priceCheck } from '../src/domain/anomaly.ts';

describe('bank account', () => {
  it('flags an account the vendor never used before, naming the last one by its last four characters', () => {
    const check = bankAccountCheck('0987654321', ['0011000000000', '0011000000000']);
    expect(check).toMatchObject({ id: 'anomaly_bank', status: 'warn', code: 'anomaly_bank.changed', params: { previous: '********0000', current: '******4321' } });
    // The Vietnamese sentence says so and never spells an account out.
    expect(check?.message).toContain('Cảnh báo');
    expect(check?.message).not.toContain('0987654321');
    expect(check?.message).not.toContain('0011000000000');
  });

  it('does not flag the same account written another way, an account used before, the first one seen, or none', () => {
    expect(bankAccountCheck('0011 000 000 000', ['0011000000000'])).toBeNull();
    expect(bankAccountCheck('0987654321', ['0011000000000', '0987654321'])).toBeNull();
    expect(bankAccountCheck('0987654321', [])).toBeNull();
    expect(bankAccountCheck(null, ['0011000000000'])).toBeNull();
    expect(bankAccountCheck('', ['0011000000000'])).toBeNull();
    expect(bankAccountCheck(undefined, ['0011000000000'])).toBeNull();
  });

  it('compares by digit runs of at least six digits, so notes and bank names make no difference (#2426)', () => {
    // The same account with a note, a bank name or other spacing is not a change; a letter inside the number is not a join.
    expect(bankAccountCheck('0011 (VCB)', ['0011'])).toBeNull();
    expect(bankAccountCheck('001122334455 (VCB)', ['0011 2233 4455'])).toBeNull();
    expect(bankAccountCheck('STK 001122334455 tại Vietcombank', ['001122334455'])).toBeNull();
    // A branch code after " - " is not part of the account.
    expect(bankAccountCheck('001122334455 - 012', ['001122334455'])).toBeNull();
    expect(bankAccountCheck('001122334455', ['001122334455 - 012'])).toBeNull();
    // "N/A" or a short code on either side is no account: nothing to compare, nothing flagged.
    expect(bankAccountCheck('N/A', ['001122334455'])).toBeNull();
    expect(bankAccountCheck('001122334455', ['N/A', '1234'])).toBeNull();
    // A different real account still warns, and the earlier one is the newest that had an account at all.
    const check = bankAccountCheck('0987 6543 21', ['N/A', '0011 2233 4455']);
    expect(check).toMatchObject({ code: 'anomaly_bank.changed', params: { previous: '********4455', current: '******4321' } });
  });

  it('flags a new account even when an account used before is printed beside it, and names the new one', () => {
    const check = bankAccountCheck('0011 2233 4455 / 0987654321', ['001122334455']);
    expect(check).toMatchObject({ code: 'anomaly_bank.changed', params: { previous: '********4455', current: '******4321' } });
    // Both accounts known from earlier invoices: no change.
    expect(bankAccountCheck('0987654321 / 001122334455', ['001122334455', '0987654321'])).toBeNull();
  });

  it('normalizes and masks account numbers', () => {
    expect(normalizeBankAccount('00-11.000 abc')).toBe('0011000ABC');
    expect(maskBankAccount('1234')).toBe('1234');
    expect(maskBankAccount('0011000000000')).toBe('********0000');
    expect(maskBankAccount('TK 0011 2233 4455 (VCB)')).toBe('********4455');
  });
});

describe('amount', () => {
  const usual = ['1000000', '1200000', '900000', '1100000', '1000000', '950000'];

  it('flags an amount three times the usual or a third of it, judged on the median of the last invoices', () => {
    expect(amountCheck('4000000', usual)).toMatchObject({ id: 'anomaly_amount', status: 'warn', code: 'anomaly_amount.unusual', params: { total: '4000000', usual: '1000000', count: '6', direction: 'high', ratio: '4.0', percent: '400' } });
    // The sentence states the rule it applied.
    expect(amountCheck('4000000', usual)?.message).toContain('cao gấp 4.0 lần mức thường');
    expect(amountCheck('4000000', usual)?.message).toContain('cảnh báo từ 3 lần');
    expect(amountCheck('300000', usual)).toMatchObject({ params: { total: '300000', direction: 'low' } });
    expect(amountCheck('3000000', usual)?.params?.direction).toBe('high');
  });

  it('does not flag an amount near the usual, nor judge a vendor with fewer than five earlier invoices', () => {
    expect(amountCheck('1500000', usual)).toBeNull();
    expect(amountCheck('2900000', usual)).toBeNull();
    expect(amountCheck('400000', usual)).toBeNull();
    expect(amountCheck('9000000', usual.slice(0, AMOUNT_MIN_HISTORY - 1))).toBeNull();
    expect(amountCheck('0', usual)).toBeNull();
  });

  it('words the same rule for a payment, naming the party and its payments, with a subject param', () => {
    const earlier = ['1000000', '1000000', '1000000', '1000000', '1000000'];
    const high = amountCheck('4000000', earlier, 'payment');
    expect(high).toMatchObject({ id: 'anomaly_amount', code: 'anomaly_amount.unusual', status: 'warn', params: { subject: 'payment', direction: 'high', usual: '1000000', count: '5' } });
    expect(high?.message).toContain('số tiền chi 4000000 đ cao gấp 4.0 lần mức thường chi cho đối tượng này');
    expect(amountCheck('300000', earlier, 'payment')?.message).toContain('chỉ bằng 30% mức thường chi');
    // The invoice wording and params are unchanged: no subject param.
    expect(amountCheck('4000000', earlier)?.params).not.toHaveProperty('subject');
    expect(amountCheck('2900000', earlier, 'payment')).toBeNull();
    // Exactly three times and exactly a third are flagged for a payment as for an invoice; a hair inside is not.
    expect(amountCheck('3000000', earlier, 'payment')?.params).toMatchObject({ direction: 'high' });
    expect(amountCheck('333333.33', ['1000000', '1000000', '1000000', '1000000', '1000000'], 'payment')?.params).toMatchObject({ direction: 'low' });
    expect(amountCheck('333334', earlier, 'payment')).toBeNull();
  });

  it('ignores earlier totals that are not amounts', () => {
    expect(amountCheck('9000000', ['x', 'y', '', '0', '-5'])).toBeNull();
  });

  it('distinguishes strictly positive finite amounts via Decimal', () => {
    expect(isPositiveAmount('0.0001')).toBe(true);
    expect(isPositiveAmount('1980000')).toBe(true);
    expect(isPositiveAmount('0')).toBe(false);
    expect(isPositiveAmount('-0')).toBe(false);
    expect(isPositiveAmount('-110000')).toBe(false);
    expect(isPositiveAmount(null)).toBe(false);
    expect(isPositiveAmount('')).toBe(false);
    expect(isPositiveAmount('abc')).toBe(false);
    expect(isPositiveAmount('NaN')).toBe(false);
    expect(isPositiveAmount('Infinity')).toBe(false);
  });
});

describe('unit price', () => {
  const earlier = [
    { documentId: 'inv-3', description: 'Cước internet tháng 10/2026', unitPrice: '1000000' },
    { documentId: 'inv-2', description: 'Cước internet tháng 09/2026', unitPrice: '1000000' },
    { documentId: 'inv-1', description: 'Cước internet tháng 08/2026', unitPrice: '1100000' },
    { documentId: 'inv-0', description: 'Giấy A4', unitPrice: '60000' },
  ];

  it('flags a price at least a quarter above the usual price of the same item across billing months', () => {
    const check = priceCheck([{ description: 'Cước internet tháng 11/2026', unitPrice: '1400000' }], earlier);
    expect(check).toMatchObject({ id: 'anomaly_price', status: 'warn', code: 'anomaly_price.jump', params: { usual: '1000000', current: '1400000', percent: '40' } });
    expect(check?.params?.item).toBe('Cước internet tháng 11/2026');
  });

  it('names the largest rise when several lines rose', () => {
    const check = priceCheck(
      [
        { description: 'Giấy A4', unitPrice: '90000' },
        { description: 'Cước internet tháng 11/2026', unitPrice: '1400000' },
      ],
      earlier,
    );
    expect(check?.params).toMatchObject({ item: 'Giấy A4', percent: '50' });
  });

  it('does not flag a price that fell, a small rise, an item with no earlier price, or a line with no price', () => {
    expect(priceCheck([{ description: 'Cước internet tháng 11/2026', unitPrice: '900000' }], earlier)).toBeNull();
    expect(priceCheck([{ description: 'Cước internet tháng 11/2026', unitPrice: '1200000' }], earlier)).toBeNull();
    expect(priceCheck([{ description: 'Mực in', unitPrice: '999999999' }], earlier)).toBeNull();
    expect(priceCheck([{ description: 'Giấy A4', unitPrice: null }], earlier)).toBeNull();
    expect(priceCheck([{ description: '12345', unitPrice: '1' }], earlier)).toBeNull();
  });

  it('keeps variant tokens with digits distinct while normalizing whitespace, punctuation and billing dates (#2424)', () => {
    // Categorization rule normalization stays unchanged.
    expect(descriptionRuleText('Giấy A4')).toBe('giay');
    expect(descriptionRuleText('Laptop Dell 5420 i7')).toBe('laptop dell');

    expect(anomalyPriceKey('Giấy A4')).toBe('giay a4');
    expect(anomalyPriceKey('Giấy A3')).toBe('giay a3');
    expect(anomalyPriceKey('  Giấy   A4 (70gsm)! ')).toBe('giay a4 70gsm');
    expect(anomalyPriceKey('Giấy-A4 / 70gsm')).toBe('giay a4 70gsm');
    expect(anomalyPriceKey('Giấy A4 80gsm')).toBe('giay a4 80gsm');
    expect(anomalyPriceKey('Laptop Dell 5420 i7')).toBe('laptop dell 5420 i7');
    expect(anomalyPriceKey('Laptop Dell 7420 i7')).toBe('laptop dell 7420 i7');
    expect(anomalyPriceKey('Gói 6 tháng')).toBe('goi 6 thang');
    expect(anomalyPriceKey('Gói 12 tháng')).toBe('goi 12 thang');
    expect(anomalyPriceKey('Bóng đèn T5')).toBe('bong den t5');
    expect(anomalyPriceKey('Bóng đèn T8')).toBe('bong den t8');
    expect(anomalyPriceKey('Thang 4 bậc')).toBe('thang 4 bac');
    expect(anomalyPriceKey('Thang 6 bậc')).toBe('thang 6 bac');
    expect(anomalyPriceKey('SN-05/2025-A')).toBe('sn 05 2025 a');
    expect(anomalyPriceKey('Cước internet tháng 10/2026')).toBe('cuoc internet thang');
    expect(anomalyPriceKey('Cước internet tháng 11')).toBe('cuoc internet thang');
    expect(anomalyPriceKey('Cước internet tháng 10 năm 2026')).toBe('cuoc internet thang');
    expect(anomalyPriceKey('Cước internet'.normalize('NFD'))).toBe(anomalyPriceKey('Cước internet'.normalize('NFC')));
    expect(anomalyPriceKey('Dịch vụ kỳ 2026-10')).toBe('dich vu ky');
    expect(anomalyPriceKey('Phí ngày 15/10/2026')).toBe('phi ngay');
    expect(anomalyPriceKey('12345')).toBeNull();
    expect(anomalyPriceKey('10/2026')).toBeNull();
    expect(anomalyPriceKey('A')).toBeNull();
    expect(anomalyPriceKey('A4')).toBe('a4');

    // Different variants on earlier invoices do not collide, while noisy formatting of the same variant matches.
    const variants = [
      { documentId: 'doc-1', description: 'Giấy A4', unitPrice: '60000' },
      { documentId: 'doc-1', description: 'Giấy A3', unitPrice: '120000' },
      { documentId: 'doc-2', description: 'Laptop Dell 5420 i7', unitPrice: '15000000' },
    ];
    expect(priceCheck([{ description: 'Giấy A3', unitPrice: '120000' }], variants)).toBeNull();
    expect(priceCheck([{ description: 'Laptop Dell 7420 i7', unitPrice: '25000000' }], variants)).toBeNull();
    expect(priceCheck([{ description: '  Giấy   A4  ', unitPrice: '90000' }], variants)).toMatchObject({
      code: 'anomaly_price.jump',
      params: { usual: '60000', current: '90000', percent: '50' },
    });
  });

  it('strips sentence-ending periods and compact date ranges while preserving embedded SKU codes (#2424)', () => {
    expect(anomalyPriceKey('Cước internet 10/2026.')).toBe('cuoc internet');
    expect(anomalyPriceKey('Cước internet tháng 10/2026.')).toBe('cuoc internet thang');
    expect(anomalyPriceKey('01/10/2026.')).toBeNull();
    expect(anomalyPriceKey('Phí ngày 01/10/2026.')).toBe('phi ngay');
    expect(anomalyPriceKey('Cước internet 10/2026. Phí duy trì')).toBe('cuoc internet phi duy tri');
    expect(anomalyPriceKey('01/10/2026-31/10/2026')).toBeNull();
    expect(anomalyPriceKey('10/2026-12/2026')).toBeNull();
    expect(anomalyPriceKey('Cước internet 01/10/2026-31/10/2026')).toBe('cuoc internet');
    expect(anomalyPriceKey('Cước internet 10/2026-12/2026.')).toBe('cuoc internet');
    expect(anomalyPriceKey('Dịch vụ 2026-10-01-2026-10-31')).toBe('dich vu');

    // Hyphenated SKUs, model codes, versioned dots, and digit-bearing variants remain distinct.
    expect(anomalyPriceKey('SN-05/2025-A')).toBe('sn 05 2025 a');
    expect(anomalyPriceKey('Model-10/2026-v2')).toBe('model 10 2026 v2');
    expect(anomalyPriceKey('SN-05/2025')).toBe('sn 05 2025');
    expect(anomalyPriceKey('05/2025-A')).toBe('05 2025 a');
    expect(anomalyPriceKey('SN-01/10/2026-31/10/2026')).toBe('sn 01 10 2026 31 10 2026');
    expect(anomalyPriceKey('01/10/2026-31/10/2026-A')).toBe('01 10 2026 31 10 2026 a');
    expect(anomalyPriceKey('Phí 10/2026.5')).toBe('phi 10 2026 5');
    expect(anomalyPriceKey('Phí 10/2026.v2')).toBe('phi 10 2026 v2');
    expect(anomalyPriceKey('Laptop Dell 5420')).toBe('laptop dell 5420');
    expect(anomalyPriceKey('T8')).toBe('t8');

    const periodHistory = [
      { documentId: 'doc-1', description: 'Cước internet 01/09/2026-30/09/2026.', unitPrice: '1000000' },
      { documentId: 'doc-2', description: 'Thiết bị SN-05/2025-A', unitPrice: '500000' },
    ];
    expect(priceCheck([{ description: 'Cước internet 01/10/2026-31/10/2026.', unitPrice: '1400000' }], periodHistory)).toMatchObject({
      code: 'anomaly_price.jump',
      params: { usual: '1000000', current: '1400000', percent: '40' },
    });
    expect(priceCheck([{ description: 'Thiết bị Model-10/2026-v2', unitPrice: '900000' }], periodHistory)).toBeNull();
  });

  it('takes at most one price per earlier invoice (up to 3) and skips multi-line keys on an invoice (#2424)', () => {
    // One earlier invoice with three lines of the same item must not fill the 3-invoice baseline; it is skipped.
    const oneMultiLineDoc = [
      { documentId: 'doc-1', description: 'Giấy A4', unitPrice: '60000' },
      { documentId: 'doc-1', description: 'Giấy A4', unitPrice: '60000' },
      { documentId: 'doc-1', description: 'Giấy A4', unitPrice: '100000' },
    ];
    expect(priceCheck([{ description: 'Giấy A4', unitPrice: '90000' }], oneMultiLineDoc)).toBeNull();

    // Multi-line invoices (including an unpriced second line with the same key) are skipped while up to 3 unambiguous
    // earlier invoices build the baseline, and older invoices beyond 3 do not enter it.
    const mixedDocs = [
      { documentId: 'doc-5', description: 'Giấy A4', unitPrice: '40000' },
      { documentId: 'doc-5', description: 'Giấy A4', unitPrice: '40000' },
      { documentId: 'doc-4', description: 'Giấy A4', unitPrice: '100000' },
      { documentId: 'doc-3', description: 'Giấy A4', unitPrice: '100000' },
      { documentId: 'doc-2', description: 'Giấy A4', unitPrice: '60000' },
      { documentId: 'doc-2-unpriced', description: 'Giấy A4', unitPrice: '60000' },
      { documentId: 'doc-2-unpriced', description: 'Giấy A4', unitPrice: null },
      { documentId: 'doc-1', description: 'Giấy A4', unitPrice: '20000' },
    ];
    // Unambiguous newest 3: doc-4 (100000), doc-3 (100000), doc-2 (60000) -> median 100000 (doc-2-unpriced & doc-5 skipped, doc-1 past 3).
    expect(priceCheck([{ description: 'Giấy A4', unitPrice: '120000' }], mixedDocs)).toBeNull();
    expect(priceCheck([{ description: 'Giấy A4', unitPrice: '130000' }], mixedDocs)).toMatchObject({
      code: 'anomaly_price.jump',
      params: { usual: '100000', current: '130000', percent: '30' },
    });

    // A key appearing on more than one line of the current invoice is skipped too, without suppressing other single-line items.
    const cleanDocs = [
      { documentId: 'doc-1', description: 'Giấy A4', unitPrice: '60000' },
      { documentId: 'doc-1', description: 'Mực in', unitPrice: '100000' },
    ];
    expect(
      priceCheck(
        [
          { description: 'Giấy A4', unitPrice: '60000' },
          { description: 'Giấy A4', unitPrice: '90000' },
        ],
        cleanDocs,
      ),
    ).toBeNull();
    expect(
      priceCheck(
        [
          { description: 'Giấy A4', unitPrice: '90000' },
          { description: 'Giấy A4', unitPrice: null },
          { description: 'Mực in', unitPrice: '150000' },
        ],
        cleanDocs,
      ),
    ).toMatchObject({ code: 'anomaly_price.jump', params: { item: 'Mực in', usual: '100000', current: '150000', percent: '50' } });
  });

  it('cuts a long item name', () => {
    const long = `Dịch vụ ${'tư vấn '.repeat(30)}`;
    const check = priceCheck([{ description: long, unitPrice: '500000' }], [{ description: long, unitPrice: '100000' }]);
    expect(check?.params?.item?.length ?? 0).toBeLessThanOrEqual(60);
  });
});

describe('newSellerCheck (#6772)', () => {
  it('flags an unverified, not_applicable or missing signature when a bank account is named, masking the account', () => {
    for (const status of ['unverified', 'not_applicable', null, undefined] as const) {
      const check = newSellerCheck('0987 6543 21', status);
      expect(check, String(status)).toMatchObject({
        id: 'anomaly_new_seller',
        status: 'warn',
        code: 'anomaly_new_seller.unverified_bank',
        params: { current: '******4321' },
      });
      expect(check?.message).toContain('Cảnh báo');
      expect(check?.message).not.toContain('0987654321');
      expect(check?.message).not.toContain('0987 6543 21');
    }
  });

  it('raises nothing when the signature is verified', () => {
    expect(newSellerCheck('0987654321', 'verified')).toBeNull();
  });

  it('raises nothing when no real bank account number is named', () => {
    for (const account of [null, undefined, '', '   ', 'N/A', 'Không có']) {
      expect(newSellerCheck(account, 'not_applicable'), String(account)).toBeNull();
      expect(newSellerCheck(account, 'unverified'), String(account)).toBeNull();
    }
  });
});

describe('anomalyChecks', () => {
  const history = { totals: ['1000000', '1000000', '1000000', '1000000', '1000000'], prices: [{ description: 'Giấy A4', unitPrice: '60000' }], bankAccounts: ['0011000000000'] };

  it('raises each flag in a fixed order, and applies the new-seller guard when history is null (#6772)', () => {
    const invoice = { sellerBankAccount: '0987654321', total: '5000000', lines: [{ description: 'Giấy A4', unitPrice: '90000' }] };
    expect(anomalyChecks(invoice, history).map((c) => c.id)).toEqual(['anomaly_bank', 'anomaly_amount', 'anomaly_price']);
    // New seller + verified signature + bank account -> nothing.
    expect(anomalyChecks({ ...invoice, signatureStatus: 'verified' }, null)).toEqual([]);
    // New seller + unverified/not_applicable/missing signature + bank account -> anomaly_new_seller.
    expect(anomalyChecks({ ...invoice, signatureStatus: 'not_applicable' }, null).map((c) => c.id)).toEqual(['anomaly_new_seller']);
    expect(anomalyChecks({ ...invoice, signatureStatus: 'unverified' }, null).map((c) => c.id)).toEqual(['anomaly_new_seller']);
    expect(anomalyChecks(invoice, null).map((c) => c.id)).toEqual(['anomaly_new_seller']);
    // New seller + unverified signature + no bank account -> nothing.
    expect(anomalyChecks({ ...invoice, sellerBankAccount: null, signatureStatus: 'not_applicable' }, null)).toEqual([]);
    // Known seller (even with no prior bank account on file) + unverified + bank account -> no anomaly_new_seller.
    expect(anomalyChecks({ ...invoice, signatureStatus: 'not_applicable' }, { totals: ['1000000'], prices: [], bankAccounts: [] })).toEqual([]);
  });

  it('judges no amount or price of an invoice that is not in dong yet, but still compares its account', () => {
    const invoice = { sellerBankAccount: '0987654321', total: null, lines: [] };
    expect(anomalyChecks(invoice, history).map((c) => c.id)).toEqual(['anomaly_bank']);
    expect(amountCheck(null, history.totals)).toBeNull();
  });

  it('raises nothing on a normal invoice', () => {
    expect(anomalyChecks({ sellerBankAccount: '0011000000000', total: '1100000', lines: [{ description: 'Giấy A4', unitPrice: '62000' }] }, history)).toEqual([]);
  });

  it('skips the amount rule on an adjustment or replacement invoice while keeping bank account and price checks (#2425)', () => {
    // A small positive delta would trip the low-amount rule on a regular invoice.
    expect(amountCheck('100000', history.totals)?.params).toMatchObject({ direction: 'low', usual: '1000000', count: '5' });

    const adjustment = { kind: 'adjustment' as const, template: '1', series: 'C26TAB', number: '1234', issueDate: '2026-09-15', note: null };
    const replacement = { ...adjustment, kind: 'replacement' as const };
    expect(anomalyChecks({ sellerBankAccount: '0011000000000', total: '100000', lines: [{ description: 'Giấy A4', unitPrice: '60000' }], related: adjustment }, history)).toEqual([]);
    expect(
      anomalyChecks({ sellerBankAccount: '0987654321', total: '100000', lines: [{ description: 'Giấy A4', unitPrice: '90000' }], related: replacement }, history).map((c) => c.id),
    ).toEqual(['anomaly_bank', 'anomaly_price']);
    expect(anomalyChecks({ sellerBankAccount: '0011000000000', total: '100000', lines: [{ description: 'Giấy A4', unitPrice: '60000' }], related: true }, history)).toEqual([]);
    expect(anomalyChecks({ sellerBankAccount: '0011000000000', total: '100000', lines: [{ description: 'Giấy A4', unitPrice: '60000' }], related: false }, history).map((c) => c.id)).toEqual([
      'anomaly_amount',
    ]);
    expect(anomalyChecks({ sellerBankAccount: '0011000000000', total: '100000', lines: [{ description: 'Giấy A4', unitPrice: '60000' }], related: null }, history).map((c) => c.id)).toEqual([
      'anomaly_amount',
    ]);
  });
});
