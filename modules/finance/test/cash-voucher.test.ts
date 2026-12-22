// Cash and bank vouchers (issue #327): the problems of a voucher, its TT133 journal, its number and its texts.
import { describe, expect, it } from 'vitest';
import {
  VOUCHER_TYPES,
  cashRootOf,
  defaultCounterAccount,
  isInflow,
  needsParty,
  voucherCode,
  zCashVoucherRequest,
  zVoucherAmount,
  type VoucherFxSettlement,
  type VoucherLine,
  type VoucherType,
} from '@ludy/kernel-contract';
import { journalIsBalanced, money, sum } from '@ludy/l10n-vn';
import { buildVoucherJournal, buildVoucherJournalEntries, voucherEntryDescription, voucherProblems, voucherTitle, voucherTotal } from '../src/domain/cash-voucher.ts';
import { assertBookAmount } from '../src/book-currency.ts';
import { cashLineCreditAccount, cashLineDebitAccount, cashRows } from '../src/misa.ts';
import { cashAmisVouchers } from '../src/misa-amis-vouchers.ts';

const PARTY = '0192f0c0-0000-7000-8000-000000000001';
const voucher = (type: VoucherType, cashAccount: string, lines: VoucherLine[], partyId: string | null = PARTY) => ({ type, cashAccount, partyId, lines });
const lines = (journal: ReturnType<typeof buildVoucherJournal>) => journal.map((j) => [j.lineNo, j.accountCode, j.debit, j.credit, j.memo]);

describe('voucher numbers', () => {
  it('writes the prefix of each type and five digits', () => {
    expect(voucherCode('cash_receipt', 1)).toBe('PT00001');
    expect(voucherCode('cash_payment', 12)).toBe('PC00012');
    expect(voucherCode('bank_credit', 123)).toBe('BC00123');
    expect(voucherCode('bank_debit', 99999)).toBe('BN99999');
  });

  it('keeps every digit past five', () => {
    expect(voucherCode('cash_payment', 123456)).toBe('PC123456');
  });
});

describe('voucher types', () => {
  it('maps each type to its money direction, cash root and usual counter account', () => {
    expect(VOUCHER_TYPES.map((t) => [t, isInflow(t), cashRootOf(t), defaultCounterAccount(t)])).toEqual([
      ['cash_receipt', true, '111', '131'],
      ['cash_payment', false, '111', '331'],
      ['bank_credit', true, '112', '131'],
      ['bank_debit', false, '112', '331'],
    ]);
  });

  it('asks for a party on 131 and 331 and their sub-accounts only', () => {
    expect(['131', '1311', '131.HN', '331', '3311', '331.NCC'].every((a) => needsParty(a))).toBe(true);
    expect(['1331', '3331', '141', '6422', '511', '1388'].some((a) => needsParty(a))).toBe(false);
  });
});

describe('voucher amounts', () => {
  it('accepts positive book-currency decimals up to 4 places and rejects fractional VND at book-currency check', () => {
    for (const ok of ['1', '1500000', '000100', '999999999999999', '1.5', '12.34', '0.001', '999999999999999.9999']) {
      expect(zVoucherAmount.safeParse(ok).success, ok).toBe(true);
    }
    for (const bad of ['0', '000', '0.00', '-5', '1.12345', '1,000', '1e6', '', ' 1', '1000000000000000']) {
      expect(zVoucherAmount.safeParse(bad).success, bad).toBe(false);
    }
    expect(() => assertBookAmount('1.5', 'VND')).toThrowError(/sổ ghi bằng VND không có số lẻ/);
    expect(assertBookAmount('1.5', 'USD')).toBe('1.5');
  });

  it('refuses a request without lines or with more than 20', () => {
    const base = { type: 'cash_payment', date: '2026-10-19', cashAccount: '1111', description: 'Trả tiền hàng' };
    expect(zCashVoucherRequest.safeParse({ ...base, lines: [] }).success).toBe(false);
    const line = { account: '331', amount: '1000' };
    expect(zCashVoucherRequest.safeParse({ ...base, lines: Array.from({ length: 20 }, () => line) }).success).toBe(true);
    expect(zCashVoucherRequest.safeParse({ ...base, lines: Array.from({ length: 21 }, () => line) }).success).toBe(false);
  });

  it('adds the lines with decimal arithmetic', () => {
    expect(voucherTotal([{ amount: '999999999999990' }, { amount: '9' }])).toBe('999999999999999');
    expect(voucherTotal([{ amount: '1500000' }, { amount: '250000' }])).toBe('1750000');
  });
});

describe('voucher problems', () => {
  it('accepts a payment from cash to a vendor and a bank credit from a customer', () => {
    expect(voucherProblems(voucher('cash_payment', '1111', [{ account: '331', amount: '5500000' }]))).toEqual([]);
    expect(voucherProblems(voucher('bank_credit', '1121.VCB', [{ account: '131', amount: '11000000' }]))).toEqual([]);
    expect(voucherProblems(voucher('cash_receipt', '111', [{ account: '1121', amount: '2000000' }], null))).toEqual([]);
  });

  it('refuses a cash account of the other kind', () => {
    expect(voucherProblems(voucher('cash_payment', '1121', [{ account: '331', amount: '1' }]))).toEqual(['CASH_ACCOUNT_TYPE']);
    expect(voucherProblems(voucher('bank_debit', '1111', [{ account: '331', amount: '1' }]))).toEqual(['CASH_ACCOUNT_TYPE']);
    expect(voucherProblems(voucher('bank_credit', '131', [{ account: '511', amount: '1' }]))).toEqual(['CASH_ACCOUNT_TYPE']);
  });

  it('refuses a line on the voucher\'s own cash account', () => {
    expect(voucherProblems(voucher('cash_receipt', '1111', [{ account: '1111', amount: '1' }]))).toEqual(['LINE_IS_CASH_ACCOUNT']);
  });

  it('asks for a party when a line settles 131 or 331', () => {
    expect(voucherProblems(voucher('bank_debit', '1121', [{ account: '6422', amount: '22000' }, { account: '331', amount: '1' }], null))).toEqual(['PARTY_REQUIRED']);
    expect(voucherProblems(voucher('bank_debit', '1121', [{ account: '6422', amount: '22000' }], null))).toEqual([]);
  });

  it('refuses a total that does not fit', () => {
    expect(voucherProblems(voucher('cash_receipt', '1111', [{ account: '131', amount: '999999999999999' }, { account: '131', amount: '1' }]))).toEqual(['TOTAL_TOO_LARGE']);
  });
});

describe('voucher journal', () => {
  it('posts a cash receipt as Dr 111x, Cr the lines', () => {
    const journal = buildVoucherJournal({ type: 'cash_receipt', cashAccount: '1111', description: 'Thu tiền hàng', lines: [{ account: '131', amount: '11000000' }] });
    expect(lines(journal)).toEqual([
      [1, '1111', '11000000', '0', 'Thu tiền hàng'],
      [2, '131', '0', '11000000', 'Thu tiền hàng'],
    ]);
    expect(journalIsBalanced(journal)).toBe(true);
  });

  it('posts a cash payment as Dr the lines, Cr 111x', () => {
    const journal = buildVoucherJournal({
      type: 'cash_payment',
      cashAccount: '1111',
      description: 'Trả tiền hàng',
      lines: [
        { account: '331', amount: '5000000', memo: 'HĐ 0000123' },
        { account: '331', amount: '500000', memo: 'HĐ 0000124' },
      ],
    });
    expect(lines(journal)).toEqual([
      [1, '331', '5000000', '0', 'HĐ 0000123'],
      [2, '331', '500000', '0', 'HĐ 0000124'],
      [3, '1111', '0', '5500000', 'Trả tiền hàng'],
    ]);
    expect(journalIsBalanced(journal)).toBe(true);
  });

  it('posts a bank credit as Dr 112x and a bank debit as Cr 112x, a fee on its own line', () => {
    const credit = buildVoucherJournal({ type: 'bank_credit', cashAccount: '1121.VCB', description: 'Khách trả tiền', lines: [{ account: '131', amount: '20000000' }] });
    expect(lines(credit)[0]).toEqual([1, '1121.VCB', '20000000', '0', 'Khách trả tiền']);
    const debit = buildVoucherJournal({
      type: 'bank_debit',
      cashAccount: '1121',
      description: 'Chuyển khoản trả nhà cung cấp',
      lines: [
        { account: '331', amount: '30000000' },
        { account: '6422', amount: '11000', memo: 'Phí chuyển khoản' },
      ],
    });
    expect(lines(debit)).toEqual([
      [1, '331', '30000000', '0', 'Chuyển khoản trả nhà cung cấp'],
      [2, '6422', '11000', '0', 'Phí chuyển khoản'],
      [3, '1121', '0', '30011000', 'Chuyển khoản trả nhà cung cấp'],
    ]);
    expect(sum(debit.map((j) => money(j.debit))).toFixed()).toBe('30011000');
    expect(journalIsBalanced(debit)).toBe(true);
  });
});

describe('voucher texts', () => {
  it('describes the entry by code, reason and party', () => {
    expect(voucherEntryDescription('PC00012', { description: 'Trả tiền hàng', party: { name: 'Công ty ABC' } })).toBe('PC00012 Trả tiền hàng (Công ty ABC)');
    expect(voucherEntryDescription('BN00001', { description: 'Phí ngân hàng', party: null })).toBe('BN00001 Phí ngân hàng');
  });

  it('titles the proposal with the type and the amount grouped by dots', () => {
    expect(voucherTitle({ type: 'cash_payment', total: '1500000', description: 'Trả tiền hàng', party: { name: 'Công ty ABC' } })).toBe(
      'Phiếu chi 1.500.000 đ: Trả tiền hàng (Công ty ABC)',
    );
    expect(voucherTitle({ type: 'bank_credit', total: '950', description: 'Lãi tiền gửi', party: null })).toBe('Giấy báo Có 950 đ: Lãi tiền gửi');
  });
});

describe('foreign-currency voucher settlements (#963)', () => {
  const fx = (patch: Partial<VoucherFxSettlement> = {}): VoucherFxSettlement => ({
    documentId: '0192f0c0-0000-7000-8000-000000000077',
    invoiceSeries: 'C26TAA',
    invoiceNumber: '0000123',
    currency: 'USD',
    foreignAmount: '100',
    bookRate: '25000',
    settlementRate: '25500',
    bookVnd: '2500000',
    paidVnd: '2550000',
    fxDiffAccount: '635',
    fxDiffVnd: '50000',
    ...patch,
  });

  it('checks FX settlement counter-accounts (131 for inflows, 331 for outflows)', () => {
    expect(voucherProblems({ type: 'bank_debit', cashAccount: '1121', partyId: PARTY, lines: [{ account: '6422', amount: '2550000', fxSettlement: fx() }] })).toContain(
      'FX_SETTLEMENT_ACCOUNT',
    );
    expect(voucherProblems({ type: 'bank_credit', cashAccount: '1121', partyId: PARTY, lines: [{ account: '331', amount: '2550000', fxSettlement: fx() }] })).toContain(
      'FX_SETTLEMENT_ACCOUNT',
    );
    expect(voucherProblems({ type: 'bank_debit', cashAccount: '1121', partyId: PARTY, lines: [{ account: '3311', amount: '2550000', fxSettlement: fx() }] })).toEqual([]);
  });

  it('builds balanced TT133 journal entries posting 635 loss or 515 gain without party on the P&L line', () => {
    const lossEntries = buildVoucherJournalEntries({
      type: 'bank_debit',
      cashAccount: '1121',
      description: 'Trả tiền NCC USD',
      lines: [{ account: '331', amount: '2550000', fxSettlement: fx() }],
    });
    expect(lossEntries).toMatchObject([
      { lineNo: 1, accountCode: '331', debit: '2500000', credit: '0' },
      { lineNo: 2, accountCode: '635', debit: '50000', credit: '0', isFxDiff: true },
      { lineNo: 3, accountCode: '1121', debit: '0', credit: '2550000' },
    ]);
    expect(journalIsBalanced(lossEntries)).toBe(true);

    const gainJournal = buildVoucherJournal({
      type: 'bank_credit',
      cashAccount: '1121',
      description: 'Thu tiền khách USD',
      lines: [{ account: '131', amount: '2550000', fxSettlement: fx({ fxDiffAccount: '515' }) }],
    });
    expect(lines(gainJournal)).toEqual([
      [1, '1121', '2550000', '0', 'Thu tiền khách USD'],
      [2, '131', '0', '2500000', 'Thu tiền khách USD'],
      [3, '515', '0', '50000', expect.stringContaining('Lãi chênh lệch tỷ giá')],
    ]);
    expect(journalIsBalanced(gainJournal)).toBe(true);
  });

  it('accepts optional fxSettlement on zCashVoucherRequest lines', () => {
    expect(
      zCashVoucherRequest.safeParse({
        type: 'bank_debit',
        date: '2026-10-19',
        cashAccount: '1121',
        partyId: PARTY,
        description: 'Trả HĐ USD',
        lines: [{ account: '331', amount: '2550000', fxSettlement: { documentId: fx().documentId, foreignAmount: '100', exchangeRate: '25500' } }],
      }).success,
    ).toBe(true);
  });

  it('exports all four FX gain/loss combinations accurately via cashRows and cashAmisVouchers without inflating 111/112 turnover', () => {
    const amisCtx = {
      branchId: '0192f0c0-0000-7000-8000-000000000002',
      purchasePurpose: '1' as const,
      serviceItemCode: null,
      salesItemCode: null,
      defaultUnitName: 'Lần',
      partyCodes: null,
      itemCodes: null,
    };
    const cases: Array<{
      name: string;
      type: 'bank_debit' | 'bank_credit' | 'cash_payment' | 'cash_receipt';
      code: string;
      cashAccount: string;
      lines: Array<{ lineNo: number; account: string; amount: string; memo: string | null; debitAccount?: string; creditAccount?: string }>;
      expectedRows: Array<[string, string, string]>;
      expectedTotal: string;
    }> = [
      {
        name: 'outflow + 515 gain (opposite-side direct 331 -> 515)',
        type: 'bank_debit',
        code: 'BN00001',
        cashAccount: '1121',
        lines: [
          { lineNo: 1, account: '331', amount: '2401000', memo: null },
          { lineNo: 2, account: '515', amount: '49000', memo: 'Lai ty gia', debitAccount: '331', creditAccount: '515' },
        ],
        expectedRows: [
          ['331', '1121', '2401000'],
          ['331', '515', '49000'],
        ],
        expectedTotal: '2401000',
      },
      {
        name: 'outflow + 635 loss (same-side Dr 331/635, Cr 1121)',
        type: 'bank_debit',
        code: 'BN00002',
        cashAccount: '1121',
        lines: [
          { lineNo: 1, account: '331', amount: '2450000', memo: null },
          { lineNo: 2, account: '635', amount: '50000', memo: 'Lo ty gia' },
        ],
        expectedRows: [
          ['331', '1121', '2450000'],
          ['635', '1121', '50000'],
        ],
        expectedTotal: '2500000',
      },
      {
        name: 'inflow + 515 gain (same-side Dr 1121, Cr 131/515)',
        type: 'bank_credit',
        code: 'BC00001',
        cashAccount: '1121',
        lines: [
          { lineNo: 1, account: '131', amount: '2450000', memo: null },
          { lineNo: 2, account: '515', amount: '50000', memo: 'Lai ty gia' },
        ],
        expectedRows: [
          ['1121', '131', '2450000'],
          ['1121', '515', '50000'],
        ],
        expectedTotal: '2500000',
      },
      {
        name: 'inflow + 635 loss (opposite-side direct 635 -> 131)',
        type: 'cash_receipt',
        code: 'PT00001',
        cashAccount: '1111',
        lines: [
          { lineNo: 1, account: '131', amount: '2401000', memo: null },
          { lineNo: 2, account: '635', amount: '49000', memo: 'Lo ty gia', debitAccount: '635', creditAccount: '131' },
        ],
        expectedRows: [
          ['1111', '131', '2401000'],
          ['635', '131', '49000'],
        ],
        expectedTotal: '2401000',
      },
    ];

    for (const c of cases) {
      const voucher = {
        sourceId: '0192f0c0-0000-7000-8000-000000000088',
        type: c.type,
        code: c.code,
        numberPeriod: '2026',
        date: '2026-10-20',
        cashAccount: c.cashAccount,
        party: { id: PARTY, name: 'Party', taxCode: '0101234564', address: 'HN' },
        personName: null,
        description: c.name,
        lines: c.lines,
      };
      const rows = cashRows(voucher);
      expect(
        rows.map((r) => [cashLineDebitAccount(r.voucher, r.line), cashLineCreditAccount(r.voucher, r.line), r.line.amount]),
        c.name,
      ).toEqual(c.expectedRows);

      const amis = cashAmisVouchers(voucher, amisCtx);
      expect(amis.blockers, c.name).toEqual([]);
      expect(amis.vouchers[0], c.name).toMatchObject({
        total_amount: expect.objectContaining({ text: c.expectedTotal }),
        detail: c.expectedRows.map(([debit_account, credit_account]) => expect.objectContaining({ debit_account, credit_account })),
      });
    }
  });
});
