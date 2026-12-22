// The voucher form and the Inbox card (#327): amounts as typed, the form's checks in both locales, the cash accounts
// offered per type and the entry the approval posts.
import { describe, expect, it } from 'vitest';
import { translatorFor } from '../src/i18n/runtime.ts';
import type { ChartAccount } from '../src/lib/accounts.ts';
import {
  addExactAmounts,
  amountUnits,
  canEnterVoucher,
  cashAccountChoices,
  computeFxSettlementPreview,
  findDuplicateVoucher,
  formatRateInput,
  isVoucherAmount,
  matchesCashRoot,
  matchesFxSettlementAccount,
  nextVoucherCursor,
  normalizeAmount,
  parseForeignAmount,
  previewVoucherJournal,
  reformatVoucherLineAmount,
  VOUCHER_PROBLEMS,
  voucherFieldError,
  voucherFormError,
  voucherProblem,
  voucherTotal,
  type VoucherForm,
} from '../src/lib/vouchers.ts';

const vi = translatorFor('vi');
const en = translatorFor('en');
const account = (code: string, active = true): ChartAccount => ({ code, name: code, parentCode: null, rootCode: code.slice(0, 3), active, custom: false });
const form = (patch: Partial<VoucherForm> = {}): VoucherForm => ({
  type: 'cash_payment',
  date: '2026-10-19',
  cashAccount: '1111',
  partyId: '0192f0c0-0000-7000-8000-000000000001',
  description: 'Trả tiền hàng',
  lines: [{ account: '331', amount: '1.500.000' }],
  ...patch,
});

describe('canEnterVoucher', () => {
  it('lets owners, admins and members enter a voucher, never viewers', () => {
    expect(['owner', 'admin', 'member'].map(canEnterVoucher)).toEqual([true, true, true]);
    expect(canEnterVoucher('viewer')).toBe(false);
    expect(canEnterVoucher(undefined)).toBe(false);
  });
});

describe('amounts as typed', () => {
  it('reads Vietnamese and English grouping as whole VND', () => {
    expect(normalizeAmount('1.500.000')).toBe('1500000');
    expect(normalizeAmount(' 1 500 000 ')).toBe('1500000');
    expect(normalizeAmount('1,500,000')).toBe('1500000');
    expect(normalizeAmount('0012')).toBe('12');
  });

  it('keeps anything else as typed, so the form refuses it', () => {
    for (const bad of ['-5', '1,5đ', 'abc', '1e6']) expect(isVoucherAmount(normalizeAmount(bad)), bad).toBe(false);
    // A decimal part or a misplaced separator is not read as a bigger whole amount (#1391 review).
    for (const bad of ['12.34', '1,5', '1.50.000', '1.500,000', '15.00']) expect(normalizeAmount(bad), bad).toBe(bad);
    expect(isVoucherAmount('0')).toBe(false);
    expect(isVoucherAmount('1500000')).toBe(true);
  });

  it('adds the lines exactly, past the safe range of JS numbers', () => {
    expect(voucherTotal([{ amount: '999.999.999.999.999' }, { amount: '1' }])).toBe('1000000000000000');
    expect(voucherTotal([{ amount: '1.000' }, { amount: 'x' }])).toBe('1000');
  });
});

describe('cashAccountChoices', () => {
  it('offers 111 accounts in use for cash vouchers and 112 accounts for bank vouchers', () => {
    const chart = [account('111'), account('1111'), account('1111.HCM', false), account('112'), account('1121'), account('1121.VCB'), account('131')];
    expect(cashAccountChoices(chart, 'cash_receipt').map((a) => a.code)).toEqual(['111', '1111']);
    expect(cashAccountChoices(chart, 'bank_debit').map((a) => a.code)).toEqual(['112', '1121', '1121.VCB']);
  });
});

describe('voucherFormError', () => {
  it('accepts a complete voucher', () => {
    expect(voucherFormError(form(), vi)).toBeNull();
  });

  it('names the first problem in Vietnamese and English', () => {
    expect(voucherFormError(form({ date: '2026-02-30' }), vi)).toBe('Hãy chọn ngày chứng từ');
    expect(voucherFormError(form({ cashAccount: '1121' }), vi)).toBe('Hãy chọn tài khoản 111 hoặc tài khoản con của 111');
    expect(voucherFormError(form({ description: '  ' }), en)).toBe('Enter the reason');
    expect(voucherFormError(form({ lines: [] }), vi)).toBe('Chứng từ cần từ 1 đến 20 dòng hạch toán');
    expect(voucherFormError(form({ lines: [{ account: '1111', amount: '1' }] }), vi)).toBe('Dòng 1: tài khoản đối ứng không được trùng tài khoản tiền');
    expect(voucherFormError(form({ lines: [{ account: '331', amount: '1' }, { account: '6422', amount: '0' }] }), en)).toBe(
      'Line 2: the amount must be a whole number of VND above 0',
    );
    expect(voucherFormError(form({ partyId: '' }), vi)).toBe('Dòng hạch toán vào 131 hoặc 331 cần chọn đối tượng');
    expect(voucherFormError(form({ partyId: '', lines: [{ account: '6422', amount: '22.000' }] }), vi)).toBeNull();
  });
});

describe('voucherFieldError', () => {
  it('words the problem of each field and each line on its own, so it sits under them (#2004)', () => {
    const bad = form({ date: '2026-02-30', description: ' ', partyId: '', lines: [{ account: '331', amount: '1' }, { account: '1111', amount: '5' }, { account: '6422', amount: 'x' }] });
    expect(voucherFieldError(bad, 'date', vi)).toBe('Hãy chọn ngày chứng từ');
    expect(voucherFieldError(bad, 'cashAccount', vi)).toBeNull();
    expect(voucherFieldError(bad, 'description', en)).toBe('Enter the reason');
    expect(voucherFieldError(bad, 'party', vi)).toBe('Dòng hạch toán vào 131 hoặc 331 cần chọn đối tượng');
    expect(voucherFieldError(bad, 0, vi)).toBeNull();
    expect(voucherFieldError(bad, 1, vi)).toBe('Dòng 2: tài khoản đối ứng không được trùng tài khoản tiền');
    expect(voucherFieldError(bad, 2, en)).toBe('Line 3: the amount must be a whole number of VND above 0');
    // A line no longer in the form (removed meanwhile) has nothing to say.
    expect(voucherFieldError(bad, 3, vi)).toBeNull();
    expect(voucherFieldError(bad, -1, vi)).toBeNull();
    expect(voucherFieldError(form({ lines: [] }), 'lines', vi)).toBe('Chứng từ cần từ 1 đến 20 dòng hạch toán');
  });
});

describe('previewVoucherJournal', () => {
  it('debits the cash account for money in and credits it for money out', () => {
    expect(previewVoucherJournal({ type: 'bank_credit', cashAccount: '1121', lines: [{ account: '131', amount: '2.000.000' }] })).toEqual([
      { accountCode: '1121', debit: '2000000', credit: '0' },
      { accountCode: '131', debit: '0', credit: '2000000' },
    ]);
    expect(
      previewVoucherJournal({
        type: 'cash_payment',
        cashAccount: '1111',
        lines: [
          { account: '331', amount: '1000000' },
          { account: '6422', amount: '50000', memo: 'Phí' },
        ],
      }),
    ).toEqual([
      { accountCode: '331', debit: '1000000', credit: '0' },
      { accountCode: '6422', debit: '50000', credit: '0', memo: 'Phí' },
      { accountCode: '1111', debit: '0', credit: '1050000' },
    ]);
  });
});

describe('voucherProblem', () => {
  it('reads the problem of a VOUCHER_INVALID refusal, and nothing else', () => {
    expect(voucherProblem({ code: 'VOUCHER_INVALID', data: { problems: ['PARTY_REQUIRED'] } })).toBe('PARTY_REQUIRED');
    expect(voucherProblem({ code: 'ACCOUNT_INACTIVE', data: { problems: ['PARTY_REQUIRED'] } })).toBeNull();
    expect(voucherProblem(null)).toBeNull();
    expect(voucherProblem({ code: 'VOUCHER_INVALID', data: { problems: ['SOMETHING_NEW'] } })).toBeNull();
  });

  it('has words for every problem the kernel names, in both locales', () => {
    for (const problem of VOUCHER_PROBLEMS) {
      expect(vi(`vouchers.problems.${problem}`)).not.toContain('vouchers.');
      expect(en(`vouchers.problems.${problem}`)).not.toContain('vouchers.');
    }
  });
});

describe('nextVoucherCursor (#509)', () => {
  const voucher = (id: string, date: string) => ({
    id,
    type: 'cash_payment' as const,
    number: 1,
    code: 'PC00001',
    date,
    cashAccount: '1111',
    party: null,
    personName: null,
    description: 'x',
    amount: '1',
    journalEntryId: null,
    reversal: null,
    proposalId: null,
  });
  const a = '018f0000-0000-7000-8000-000000000001';
  const b = '018f0000-0000-7000-8000-000000000002';

  it('starts the next page after the last voucher shown, while older ones follow', () => {
    expect(nextVoucherCursor({ items: [voucher(b, '2026-09-20'), voucher(a, '2026-09-01')], more: true })).toEqual({ date: '2026-09-01', id: a });
  });

  it('asks for no next page on the last page or an empty one', () => {
    expect(nextVoucherCursor({ items: [voucher(a, '2026-09-01')], more: false })).toBeUndefined();
    expect(nextVoucherCursor({ items: [], more: true })).toBeUndefined();
  });
});

// The hint shown while a voucher is typed (#3607): the same date, total and counterparty as a posted one.
describe('the duplicate voucher hint', () => {
  const posted = (patch: Record<string, unknown> = {}) => ({
    code: 'PC00012',
    type: 'cash_payment' as const,
    date: '2026-11-17',
    amount: '1500000.0000',
    party: { id: 'p1' },
    personName: null as string | null,
    reversal: null as unknown,
    ...patch,
  });
  const typed = (patch: Record<string, unknown> = {}) => ({ type: 'cash_payment' as const, date: '2026-11-17', total: '1500000', partyId: 'p1', personName: '', ...patch });

  it('reads amounts as amounts, whatever the spelling', () => {
    expect(amountUnits('1.500.000')).toBe(amountUnits('1500000.0000'));
    expect(amountUnits('1500000')).toBe(15_000_000_000n);
    expect(amountUnits('abc')).toBeNull();
    expect(amountUnits('')).toBeNull();
  });

  it('finds the voucher with the same date, total and party', () => {
    const rows = [posted({ code: 'PC00001', date: '2026-11-16' }), posted()];
    expect(findDuplicateVoucher(rows, typed())?.code).toBe('PC00012');
    // The total as typed in the form, grouped, and as the server sends it, with decimals, are the same amount.
    expect(findDuplicateVoucher(rows, typed({ total: '1.500.000' }))?.code).toBe('PC00012');
  });

  it('finds nothing when one of the three differs, or the voucher is on the other side of the cash box or reversed', () => {
    const rows = [posted()];
    expect(findDuplicateVoucher(rows, typed({ date: '2026-11-18' }))).toBeNull();
    expect(findDuplicateVoucher(rows, typed({ total: '1500001' }))).toBeNull();
    expect(findDuplicateVoucher(rows, typed({ partyId: 'p2' }))).toBeNull();
    expect(findDuplicateVoucher(rows, typed({ partyId: '' }))).toBeNull();
    expect(findDuplicateVoucher(rows, typed({ type: 'cash_receipt' }))).toBeNull();
    expect(findDuplicateVoucher(rows, typed({ type: 'bank_debit' }))?.code).toBe('PC00012');
    expect(findDuplicateVoucher([posted({ reversal: { id: 'r1', entryDate: '2026-11-18' } })], typed())).toBeNull();
  });

  it('matches a typed person by name without case, and two vouchers with no counterparty at all', () => {
    const rows = [posted({ party: null, personName: 'Nguyễn Văn Nam' })];
    expect(findDuplicateVoucher(rows, typed({ partyId: '', personName: ' nguyễn văn nam ' }))).not.toBeNull();
    expect(findDuplicateVoucher(rows, typed({ partyId: '', personName: 'Trần Thị Bé' }))).toBeNull();
    const bare = [posted({ party: null, personName: null, amount: '22000' })];
    expect(findDuplicateVoucher(bare, typed({ partyId: '', total: '22.000' }))).not.toBeNull();
  });

  it('says nothing before there is a date and a total', () => {
    const rows = [posted()];
    expect(findDuplicateVoucher(rows, typed({ total: '' }))).toBeNull();
    expect(findDuplicateVoucher(rows, typed({ total: '0' }))).toBeNull();
    expect(findDuplicateVoucher(rows, typed({ date: '' }))).toBeNull();
    expect(findDuplicateVoucher(rows, typed({ date: '2026-02-31' }))).toBeNull();
  });
});

describe('foreign-currency voucher preview (#963)', () => {
  const invoice = {
    documentId: '018f0000-0000-7000-8000-000000000099',
    series: 'C26TAA',
    number: '0000100',
    issueDate: '2026-10-01',
    partyId: '018f0000-0000-7000-8000-000000000001',
    partyName: 'NCC Nuoc Ngoai',
    currency: 'USD',
    bookRate: '25000',
    foreignTotal: '100',
    bookTotal: '2500000',
    settledForeign: '0',
    settledBookVnd: '0',
    remainingForeign: '100',
    remainingBookVnd: '2500000',
  };

  it('parses foreign amounts and computes 515 gain and 635 loss identically to the server', () => {
    expect(parseForeignAmount('100.50', 2)).toBe('100.5');
    expect(parseForeignAmount('100.123', 2)).toBeNull();
    expect(parseForeignAmount('1,000', 2)).toBeNull();
    expect(parseForeignAmount('1,000', 3)).toBeNull();
    expect(parseForeignAmount('1.234', 3)).toBe('1.234');
    expect(addExactAmounts('0.1', '0.2')).toBe('0.3');

    const kwdInvoice = { ...invoice, currency: 'KWD', bookRate: '185.125', foreignTotal: '10', bookTotal: '1851', remainingForeign: '10', remainingBookVnd: '1851' };
    expect(formatRateInput(kwdInvoice.bookRate)).toBe('185,125');
    const kwdAtBook = computeFxSettlementPreview({
      voucherType: 'bank_debit',
      invoice: kwdInvoice,
      foreignAmountText: '1.234',
      settlementRateText: formatRateInput(kwdInvoice.bookRate),
    });
    expect(kwdAtBook).toEqual({
      ok: true,
      settlement: expect.objectContaining({
        foreignAmount: '1.234',
        bookRate: '185.125',
        settlementRate: '185.125',
        paidVnd: '228',
        bookVnd: '228',
        fxDiffAccount: null,
        fxDiffVnd: '0',
      }),
    });
    const kwdEdited = computeFxSettlementPreview({
      voucherType: 'bank_debit',
      invoice: kwdInvoice,
      foreignAmountText: '1.234',
      settlementRateText: '185,126',
    });
    expect(kwdEdited).toEqual({
      ok: true,
      settlement: expect.objectContaining({
        settlementRate: '185.126',
        paidVnd: '228',
      }),
    });

    const krwBad = computeFxSettlementPreview({
      voucherType: 'bank_debit',
      invoice: { ...invoice, currency: 'KRW', bookRate: '18', foreignTotal: '100', bookTotal: '1800', remainingForeign: '100', remainingBookVnd: '1800' },
      foreignAmountText: '10.5',
      settlementRateText: '18',
    });
    expect(krwBad).toEqual({ ok: false, code: 'INVALID_FOREIGN_AMOUNT' });

    const loss = computeFxSettlementPreview({
      voucherType: 'bank_debit',
      invoice,
      foreignAmountText: '100',
      settlementRateText: '25.500',
    });
    expect(loss).toEqual({
      ok: true,
      settlement: expect.objectContaining({
        bookVnd: '2500000',
        paidVnd: '2550000',
        fxDiffAccount: '635',
        fxDiffVnd: '50000',
      }),
    });

    const gain = computeFxSettlementPreview({
      voucherType: 'bank_credit',
      invoice,
      foreignAmountText: '100',
      settlementRateText: '25500',
    });
    expect(gain).toEqual({
      ok: true,
      settlement: expect.objectContaining({
        bookVnd: '2500000',
        paidVnd: '2550000',
        fxDiffAccount: '515',
        fxDiffVnd: '50000',
      }),
    });

    expect(loss.ok).toBe(true);
    const settled = (loss as Extract<typeof loss, { ok: true }>).settlement;
    expect(
      previewVoucherJournal({
        type: 'bank_debit',
        cashAccount: '1121',
        lines: [{ account: '331', amount: settled.paidVnd, fxSettlement: settled }],
      }),
    ).toEqual([
      { accountCode: '331', debit: '2500000', credit: '0' },
      { accountCode: '635', debit: '50000', credit: '0', memo: expect.stringContaining('Lỗ chênh lệch tỷ giá') },
      { accountCode: '1121', debit: '0', credit: '2550000' },
    ]);
  });
});

describe('Global multi-currency book amounts & FX minor-unit rounding (#11618)', () => {
  it('parses decimal USD/KWD/CLF voucher amounts while keeping VND 0-decimal integer parity', () => {
    // USD (2 minor units)
    expect(normalizeAmount('12.34', 'USD')).toBe('12.34');
    expect(normalizeAmount('1,234.56', 'USD')).toBe('1234.56');
    expect(normalizeAmount('1 234.50', 'USD')).toBe('1234.5');
    expect(normalizeAmount('0.50', 'USD')).toBe('0.5');
    expect(normalizeAmount('12.00', 'USD')).toBe('12');
    expect(isVoucherAmount(normalizeAmount('12.34', 'USD'), 'USD')).toBe(true);
    expect(isVoucherAmount(normalizeAmount('1,234.56', 'USD'), 'USD')).toBe(true);
    // Excess decimals rejected for USD (never misparsed as 1234)
    expect(normalizeAmount('12.345', 'USD')).toBe('12.345');
    expect(isVoucherAmount(normalizeAmount('12.345', 'USD'), 'USD')).toBe(false);
    expect(normalizeAmount('1.234', 'USD')).toBe('1.234');
    expect(isVoucherAmount(normalizeAmount('1.234', 'USD'), 'USD')).toBe(false);

    // KWD (3 minor units): "1.234" is 1.234 KWD, NEVER 1234
    expect(normalizeAmount('1.234', 'KWD')).toBe('1.234');
    expect(isVoucherAmount(normalizeAmount('1.234', 'KWD'), 'KWD')).toBe(true);
    expect(isVoucherAmount(normalizeAmount('1.2345', 'KWD'), 'KWD')).toBe(false);
    // Locale-aware Vietnamese decimal input for USD & KWD (never misread 1,234 KWD as 1234)
    expect(normalizeAmount('12,34', 'USD', 'vi')).toBe('12.34');
    expect(normalizeAmount('1.234,56', 'USD', 'vi')).toBe('1234.56');
    expect(normalizeAmount('1,234', 'KWD', 'vi')).toBe('1.234');
    expect(normalizeAmount('1,234', 'KWD', 'en')).toBe('1234');
    // Without locale, ambiguous "1,234" is rejected for 3+-decimal currencies
    expect(normalizeAmount('1,234', 'KWD')).toBe('1,234');
    expect(isVoucherAmount(normalizeAmount('1,234', 'KWD'), 'KWD')).toBe(false);

    // CLF (4 minor units)
    expect(normalizeAmount('0.0001', 'CLF')).toBe('0.0001');
    expect(isVoucherAmount(normalizeAmount('0.0001', 'CLF'), 'CLF')).toBe(true);

    // VND (0 minor units): Vietnamese thousands grouping works; fractional input rejected
    expect(normalizeAmount('500.000', 'VND')).toBe('500000');
    expect(isVoucherAmount(normalizeAmount('500.000', 'VND'), 'VND')).toBe(true);
    expect(normalizeAmount('12.34', 'VND')).toBe('12.34');
    expect(isVoucherAmount(normalizeAmount('12.34', 'VND'), 'VND')).toBe(false);
  });

  it('sums decimal voucher lines and previews journals without JS float drift', () => {
    expect(voucherTotal([{ amount: '0.1' }, { amount: '0.2' }], 'USD')).toBe('0.3');
    expect(voucherTotal([{ amount: '12.34' }, { amount: '1,000.66' }], 'USD')).toBe('1013');
    expect(voucherTotal([{ amount: '1.234' }, { amount: '2.345' }], 'KWD')).toBe('3.579');
    expect(voucherTotal([{ amount: '12.34' }, { amount: '12.345' }], 'USD')).toBe('12.34');

    const usdForm = form({ lines: [{ account: '331', amount: '12.34' }] });
    expect(voucherFormError(usdForm, en, 'USD')).toBeNull();
    expect(voucherFormError(usdForm, en, 'VND')).toBe('Line 1: the amount must be a whole number of VND above 0');

    expect(
      previewVoucherJournal(
        {
          type: 'bank_credit',
          cashAccount: '1121',
          lines: [
            { account: '131', amount: '12.34' },
            { account: '5111', amount: '5.66' },
          ],
        },
        { currency: 'USD' },
      ),
    ).toEqual([
      { accountCode: '1121', debit: '18', credit: '0' },
      { accountCode: '131', debit: '0', credit: '12.34' },
      { accountCode: '5111', debit: '0', credit: '5.66' },
    ]);

    expect(
      findDuplicateVoucher(
        [
          {
            code: 'PC00099',
            type: 'cash_payment',
            date: '2026-11-17',
            amount: '12.3400',
            party: { id: 'p1' },
            personName: null,
            reversal: null,
          },
        ],
        { type: 'cash_payment', date: '2026-11-17', total: '12.34', partyId: 'p1', personName: '' },
        'USD',
      )?.code,
    ).toBe('PC00099');
  });

  it('rounds FX settlement paidAmount to exact baseCurrency minor units (ROUND_HALF_UP parity with DB)', () => {
    // Global USD org (2 decimals) settling EUR invoice: 10 EUR * 1.0855 = 10.855 -> 10.86 USD (NOT integer 11)
    const eurInvoiceOnUsdOrg = {
      documentId: '018f0000-0000-7000-8000-000000000101',
      series: 'INV',
      number: '0000101',
      issueDate: '2026-10-01',
      partyId: '018f0000-0000-7000-8000-000000000001',
      partyName: 'Acme Europe',
      currency: 'EUR',
      bookRate: '1.08',
      foreignTotal: '10',
      bookTotal: '10.8',
      settledForeign: '0',
      settledBookVnd: '0',
      remainingForeign: '10',
      remainingBookVnd: '10.8',
    };
    const usdRes = computeFxSettlementPreview({
      voucherType: 'bank_debit',
      invoice: eurInvoiceOnUsdOrg,
      foreignAmountText: '10',
      settlementRateText: '1.0855',
      baseCurrency: 'USD',
    });
    expect(usdRes).toEqual({
      ok: true,
      settlement: expect.objectContaining({
        bookVnd: '10.8',
        paidVnd: '10.86',
        fxDiffAccount: '635',
        fxDiffVnd: '0.06',
      }),
    });

    // Global KWD org (3 decimals) settling USD invoice: 10 USD * 0.30655 = 3.0655 -> 3.066 KWD
    const usdInvoiceOnKwdOrg = {
      ...eurInvoiceOnUsdOrg,
      documentId: '018f0000-0000-7000-8000-000000000102',
      currency: 'USD',
      bookRate: '0.306',
      foreignTotal: '10',
      bookTotal: '3.06',
      remainingForeign: '10',
      remainingBookVnd: '3.06',
    };
    const kwdRes = computeFxSettlementPreview({
      voucherType: 'bank_credit',
      invoice: usdInvoiceOnKwdOrg,
      foreignAmountText: '10',
      settlementRateText: '0.30655',
      baseCurrency: 'KWD',
    });
    expect(kwdRes).toEqual({
      ok: true,
      settlement: expect.objectContaining({
        bookVnd: '3.06',
        paidVnd: '3.066',
        fxDiffAccount: '515',
        fxDiffVnd: '0.006',
      }),
    });

    // Vietnam VND org (0 decimals) settling USD invoice: 10.5 USD * 25000.05 = 262500.525 -> 262501 VND
    const usdInvoiceOnVndOrg = {
      ...eurInvoiceOnUsdOrg,
      documentId: '018f0000-0000-7000-8000-000000000103',
      currency: 'USD',
      bookRate: '25000',
      foreignTotal: '10.5',
      bookTotal: '262500',
      remainingForeign: '10.5',
      remainingBookVnd: '262500',
    };
    const vndRes = computeFxSettlementPreview({
      voucherType: 'bank_debit',
      invoice: usdInvoiceOnVndOrg,
      foreignAmountText: '10.5',
      settlementRateText: '25000.05',
      baseCurrency: 'VND',
    });
    expect(vndRes).toEqual({
      ok: true,
      settlement: expect.objectContaining({
        bookVnd: '262500',
        paidVnd: '262501',
        fxDiffAccount: '635',
        fxDiffVnd: '1',
      }),
    });
  });

  it('uses international 7050/7150 FX gain/loss accounts when an international regime is active (#11702)', () => {
    const intlRes = computeFxSettlementPreview({
      voucherType: 'bank_credit',
      invoice: {
        documentId: '018f0000-0000-7000-8000-000000000104',
        series: 'INTL',
        number: '0000200',
        issueDate: '2026-10-01',
        partyId: '018f0000-0000-7000-8000-000000000001',
        partyName: 'Global Customer',
        currency: 'EUR',
        bookRate: '1.08',
        foreignTotal: '10',
        bookTotal: '10.8',
        settledForeign: '0',
        settledBookVnd: '0',
        remainingForeign: '10',
        remainingBookVnd: '10.8',
      },
      foreignAmountText: '10',
      settlementRateText: '1.1',
      baseCurrency: 'USD',
      regime: 'us_gaap',
    });
    expect(intlRes).toEqual({
      ok: true,
      settlement: expect.objectContaining({
        bookVnd: '10.8',
        paidVnd: '11',
        fxDiffAccount: '7050',
        fxDiffVnd: '0.2',
      }),
    });
  });
});

describe('international regime cash/bank vouchers (#11702)', () => {
  const intlChart = [
    account('1000'),
    account('1000.USD'),
    account('1000.OLD', false),
    account('10001'),
    account('1010'),
    account('1010.CHASE'),
    account('1100'),
    account('2000'),
    account('6200'),
    account('111'),
    account('112'),
  ];

  it('offers 1000/1010 accounts (and dot-tagged sub-accounts) for international regimes and excludes VN 111/112', () => {
    for (const regime of ['us_gaap', 'uk_gaap', 'ifrs_sme'] as const) {
      expect(cashAccountChoices(intlChart, 'cash_receipt', regime).map((a) => a.code)).toEqual(['1000', '1000.USD']);
      expect(cashAccountChoices(intlChart, 'cash_payment', regime).map((a) => a.code)).toEqual(['1000', '1000.USD']);
      expect(cashAccountChoices(intlChart, 'bank_credit', regime).map((a) => a.code)).toEqual(['1010', '1010.CHASE']);
      expect(cashAccountChoices(intlChart, 'bank_debit', regime).map((a) => a.code)).toEqual(['1010', '1010.CHASE']);
      expect(matchesCashRoot('10001', 'cash_payment', regime)).toBe(false);
      expect(matchesFxSettlementAccount('1100', 'cash_receipt', regime)).toBe(true);
      expect(matchesFxSettlementAccount('2000', 'bank_debit', regime)).toBe(true);
      expect(matchesFxSettlementAccount('131', 'cash_receipt', regime)).toBe(false);
    }
  });

  it('validates international cash/bank accounts and party requirements for us_gaap, uk_gaap, and ifrs_sme', () => {
    for (const regime of ['us_gaap', 'uk_gaap', 'ifrs_sme'] as const) {
      const validCash = form({
        type: 'cash_payment',
        cashAccount: '1000',
        partyId: '0192f0c0-0000-7000-8000-000000000001',
        lines: [{ account: '2000', amount: '125.50' }],
      });
      expect(voucherFormError(validCash, en, 'USD', 'en', regime)).toBeNull();

      const validBank = form({
        type: 'bank_credit',
        cashAccount: '1010',
        partyId: '',
        lines: [{ account: '6200', amount: '400' }],
      });
      expect(voucherFormError(validBank, en, 'USD', 'en', regime)).toBeNull();

      // Rejects VN 111 on an international cash voucher and reports root 1000.
      const vnCashOnIntl = form({
        type: 'cash_payment',
        cashAccount: '111',
        lines: [{ account: '6200', amount: '50' }],
      });
      expect(voucherFieldError(vnCashOnIntl, 'cashAccount', en, 'USD', 'en', regime)).toContain('1000');

      // Requires party for 2000 (AP) / 1100 (AR) under international regimes.
      const missingParty = form({
        type: 'cash_payment',
        cashAccount: '1000',
        partyId: '',
        lines: [{ account: '2000', amount: '50' }],
      });
      expect(voucherFieldError(missingParty, 'party', en, 'USD', 'en', regime)).not.toBeNull();
    }
  });
});

describe('locale-safe voucher line amounts (#11702)', () => {
  it('preserves exact KWD 3-decimal amounts across vi <-> en locale switches without 1000x inflation', () => {
    const viToEn = reformatVoucherLineAmount('1,234', 'vi', 'en', 'KWD');
    expect(viToEn).toEqual({ amount: '1.234', amountLocale: 'en' });
    expect(normalizeAmount(viToEn.amount, 'KWD', viToEn.amountLocale)).toBe('1.234');

    const enToVi = reformatVoucherLineAmount(viToEn.amount, 'en', 'vi', 'KWD');
    expect(enToVi).toEqual({ amount: '1,234', amountLocale: 'vi' });
    expect(normalizeAmount(enToVi.amount, 'KWD', enToVi.amountLocale)).toBe('1.234');

    const groupedViToEn = reformatVoucherLineAmount('1.234,567', 'vi', 'en', 'KWD');
    expect(groupedViToEn).toEqual({ amount: '1,234.567', amountLocale: 'en' });
    expect(normalizeAmount(groupedViToEn.amount, 'KWD', groupedViToEn.amountLocale)).toBe('1234.567');
  });

  it('preserves USD 2-decimal and VND 0-decimal amounts across locale switches and keeps invalid input invalid', () => {
    expect(reformatVoucherLineAmount('12,50', 'vi', 'en', 'USD')).toEqual({ amount: '12.5', amountLocale: 'en' });
    expect(reformatVoucherLineAmount('1.500.000', 'vi', 'en', 'VND')).toEqual({ amount: '1500000', amountLocale: 'en' });
    // Partial or over-precision text stays bound to its edit locale and remains invalid.
    expect(reformatVoucherLineAmount('12,', 'vi', 'en', 'KWD')).toEqual({ amount: '12,', amountLocale: 'vi' });
    expect(reformatVoucherLineAmount('12,3456', 'vi', 'en', 'KWD')).toEqual({ amount: '12,3456', amountLocale: 'vi' });
  });

  it('honors per-line amountLocale in voucherTotal, voucherFormError, and previewVoucherJournal even before reformat runs', () => {
    const kwdForm = form({
      cashAccount: '1010',
      type: 'bank_debit',
      partyId: '',
      lines: [{ account: '6200', amount: '1,234', amountLocale: 'vi' }],
    });
    // Live locale switched to 'en', while line was typed in 'vi': must read 1.234 KWD, never 1234 KWD.
    expect(voucherTotal(kwdForm.lines, 'KWD', 'en')).toBe('1.234');
    expect(voucherFormError(kwdForm, en, 'KWD', 'en', 'ifrs_sme')).toBeNull();
    expect(previewVoucherJournal(kwdForm, { currency: 'KWD', locale: 'en' })).toEqual([
      { accountCode: '6200', debit: '1.234', credit: '0' },
      { accountCode: '1010', debit: '0', credit: '1.234' },
    ]);
  });
});
