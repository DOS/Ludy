// SPDX-License-Identifier: AGPL-3.0-only
// The cash count worksheet logic (#8158 slice 1): the difference follows the record's own line (book less counted), the entry books a shortage to 1381 and a surplus to 3381 in whole dong, a denomination
// breakdown is added up exactly, and the CSV of the record neutralises a formula typed into any cell.
import { describe, expect, it } from 'vitest';
import {
  CASH_SHORTAGE_ACCOUNT,
  CASH_SURPLUS_ACCOUNT,
  buildCashCountCsv,
  cashCountCsvFilename,
  cashCountDateLabel,
  cashGap,
  cashGapEntry,
  cashGapVoucher,
  denominationProblems,
  denominationTotal,
  type CashCountCsvLabels,
  type CashCountRecord,
} from '../src/lib/cash-count.ts';
import { CSV_UTF8_BOM } from '../src/lib/project-csv-export.ts';

describe('cashGap', () => {
  it('is the book balance less the amount counted: a shortage is positive, a surplus negative', () => {
    expect(cashGap('5000000', '4800000')).toEqual({ difference: '200000', kind: 'shortage' });
    expect(cashGap('5000000', '5100000')).toEqual({ difference: '-100000', kind: 'surplus' });
    expect(cashGap('5000000', '5000000')).toEqual({ difference: '0', kind: 'none' });
  });

  it('is exact on amounts a JS number would round', () => {
    expect(cashGap('0.3', '0.1')).toEqual({ difference: '0.2', kind: 'shortage' });
    expect(cashGap('9007199254740993', '9007199254740992')).toEqual({ difference: '1', kind: 'shortage' });
  });
});

describe('cashGapEntry', () => {
  it('books a shortage as Dr 1381 / Cr the cash account', () => {
    expect(cashGapEntry('1111', '200000')).toEqual([
      { account: CASH_SHORTAGE_ACCOUNT, debit: '200000', credit: '0' },
      { account: '1111', debit: '0', credit: '200000' },
    ]);
    expect(CASH_SHORTAGE_ACCOUNT).toBe('1381');
  });

  it('books a surplus as Dr the cash account / Cr 3381', () => {
    expect(cashGapEntry('1111', '-100000')).toEqual([
      { account: '1111', debit: '100000', credit: '0' },
      { account: CASH_SURPLUS_ACCOUNT, debit: '0', credit: '100000' },
    ]);
    expect(CASH_SURPLUS_ACCOUNT).toBe('3381');
  });

  it('balances, uses whole dong, and gives nothing for no gap or a gap that rounds to nothing', () => {
    const lines = cashGapEntry('1111', '1500.4');
    expect(lines.map((l) => l.debit)).toEqual(['1500', '0']);
    expect(lines.map((l) => l.credit)).toEqual(['0', '1500']);
    expect(cashGapEntry('1111', '0')).toEqual([]);
    expect(cashGapEntry('1111', '0.4')).toEqual([]);
  });
});

describe('denominations', () => {
  it('adds the rows up exactly: the person names the denominations', () => {
    expect(denominationTotal([{ denomination: '500000', count: '3' }, { denomination: '200000', count: '2' }, { denomination: '1000', count: '7' }])).toBe('1907000');
    expect(denominationTotal([{ denomination: '0.5', count: '3' }])).toBe('1.5');
    expect(denominationTotal([])).toBe('0');
  });

  it('names the rows that cannot be added up and gives no total while there is one', () => {
    const rows = [{ denomination: '500000', count: '1' }, { denomination: '', count: '2' }, { denomination: '1000', count: '1.5' }, { denomination: '-5', count: '1' }, { denomination: '0', count: '1' }, { denomination: '2000', count: '' }];
    expect(denominationProblems(rows)).toEqual([1, 2, 3, 4, 5]);
    expect(denominationTotal(rows)).toBeNull();
    expect(denominationProblems([{ denomination: ' 500000 ', count: ' 2 ' }])).toEqual([]);
  });
});

describe('cashGapVoucher', () => {
  const text = { description: 'Chênh lệch kiểm quỹ ngày 05/10/2026', note: 'Bắt đầu từ biên bản kiểm quỹ' };

  it('starts the journal voucher of a shortage, dated the day of the count, with the sides the form takes (empty for none)', () => {
    expect(cashGapVoucher('1111', '200000', '2026-10-05', text)).toEqual({
      description: text.description,
      date: '2026-10-05',
      note: text.note,
      lines: [
        { account: '1381', debit: '200000', credit: '' },
        { account: '1111', debit: '', credit: '200000' },
      ],
    });
  });

  it('starts the opposite voucher for a surplus and none when there is no gap', () => {
    expect(cashGapVoucher('1111', '-100000', '2026-10-05', text)?.lines).toEqual([
      { account: '1111', debit: '100000', credit: '' },
      { account: '3381', debit: '', credit: '100000' },
    ]);
    expect(cashGapVoucher('1111', '0', '2026-10-05', text)).toBeNull();
  });
});

describe('the CSV of the record', () => {
  const labels: CashCountCsvLabels = {
    title: 'Bảng kiểm kê quỹ',
    date: 'Ngày',
    account: 'Tài khoản',
    book: 'Số dư sổ quỹ',
    counted: 'Số kiểm kê',
    denomination: 'Mệnh giá',
    count: 'Số tờ',
    amount: 'Số tiền',
    gap: 'Chênh lệch',
    gapKind: { shortage: 'Thiếu quỹ', surplus: 'Thừa quỹ', none: 'Khớp sổ' },
    reason: 'Lý do',
    conclusion: 'Kết luận',
    accountant: 'Đại diện kế toán',
    treasurer: 'Đại diện thủ quỹ',
  };
  const record: CashCountRecord = {
    date: '2026-10-05',
    account: '1111',
    bookBalance: '5000000',
    counted: '4800000',
    rows: [{ denomination: '500000', count: '9' }, { denomination: '100000', count: '3' }],
    reason: 'Chưa rõ',
    conclusion: 'Báo giám đốc',
    accountantName: 'Lan',
    treasurerName: 'Minh',
  };
  const lines = (csv: string) => csv.replace(CSV_UTF8_BOM, '').trimEnd().split('\r\n');

  it('starts with the byte order mark, lists the record and writes the gap as an amount with its kind in words', () => {
    const csv = buildCashCountCsv(record, labels);
    expect(csv.startsWith(CSV_UTF8_BOM)).toBe(true);
    expect(lines(csv)).toEqual([
      'Bảng kiểm kê quỹ',
      'Ngày,2026-10-05',
      'Tài khoản,1111',
      'Số dư sổ quỹ,5000000',
      'Số kiểm kê,4800000',
      'Mệnh giá,Số tờ,Số tiền',
      '500000,9,4500000',
      '100000,3,300000',
      'Chênh lệch,200000,Thiếu quỹ',
      'Lý do,Chưa rõ',
      'Kết luận,Báo giám đốc',
      'Đại diện kế toán,Lan',
      'Đại diện thủ quỹ,Minh',
    ]);
  });

  it('writes a surplus as a positive amount, never a leading minus a spreadsheet could read as a formula', () => {
    const csv = buildCashCountCsv({ ...record, counted: '5100000', rows: [] }, labels);
    expect(lines(csv)).toContain('Chênh lệch,100000,Thừa quỹ');
    expect(csv).not.toContain("'-");
  });

  it('neutralises a formula typed into the reason, the conclusion or a name (= + - @ tab CR), and quotes what needs it', () => {
    const csv = buildCashCountCsv(
      { ...record, reason: '=HYPERLINK("http://x","a")', conclusion: '+1+1', accountantName: '@SUM(A1)', treasurerName: '-2+3' },
      labels,
    );
    const out = lines(csv);
    expect(out).toContain('Lý do,"\'=HYPERLINK(""http://x"",""a"")"');
    expect(out).toContain("Kết luận,'+1+1");
    expect(out).toContain("Đại diện kế toán,'@SUM(A1)");
    expect(out).toContain("Đại diện thủ quỹ,'-2+3");
    const tab = buildCashCountCsv({ ...record, reason: '\t=1+1' }, labels);
    expect(tab).toContain("Lý do,'\t=1+1");
    const cr = buildCashCountCsv({ ...record, conclusion: '\r=1+1' }, labels);
    expect(cr).toContain('Kết luận,"\'\r=1+1"');
  });

  it('leaves the book balance blank and the gap out when the entity has no cash book', () => {
    const out = lines(buildCashCountCsv({ ...record, bookBalance: null }, labels));
    expect(out).toContain('Số dư sổ quỹ,');
    expect(out.some((l) => l.startsWith('Chênh lệch'))).toBe(false);
  });
});

describe('labels', () => {
  it('writes the date as the books do and names the file by the day', () => {
    expect(cashCountDateLabel('2026-10-05')).toBe('05/10/2026');
    expect(cashCountCsvFilename('2026-10-05')).toBe('kiem-quy-2026-10-05.csv');
  });
});
