// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { EXTRACT_LIMITS, type ExtractClient } from '@ludy/extract-contract';
import { sha256Hex, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import {
  PDF_BANK_STATEMENT_MAX_TEXT_CHARS,
  detectPdfBankCode,
  parseBankStatementText,
  parseBankStatementTextAmount,
  pdfStatementFileRows,
  readStatementFile,
  type StatementStageOutcome,
} from '../src/index.ts';

const VCB_STATEMENT_TEXT = [
  'NGAN HANG TMCP NGOAI THUONG VIET NAM - VIETCOMBANK',
  'SAO KE TAI KHOAN / ACCOUNT STATEMENT',
  'So tai khoan: 0011000002',
  'So du dau ky: 100.000.000 VND',
  'Ngay GD | So CT | Ghi no | Ghi co | So du | Noi dung',
  '01/09/2026 | 5201.12345 | 0 | 15.500.000 | 115.500.000 | KHACH HANG ALPHA THANH TOAN HD 001',
  '02/09/2026 | 5201.12346 | 2.250.000,50 | 0 | 113.249.999,50 | THANH TOAN NCC BETA',
  '03/09/2026 | 5201.12347 | 49.999,50 | 0 | 113.200.000,00 | PHI DICH VU NGAN HANG',
  'So du cuoi ky: 113.200.000 VND',
].join('\n');

const TCB_STATEMENT_TEXT = [
  'TECHCOMBANK - Ngan hang TMCP Ky Thuong Viet Nam',
  'ACCOUNT STATEMENT / SAO KE TAI KHOAN',
  'Account Number: 19011122233300',
  'Opening Balance: 50,000,000.00',
  'Transaction Date  Details  Ref No  Debit  Credit  Balance',
  '05/09/2026 THANH TOAN HOP DONG DICH VU FT26248000001 0 12,500,000.00 62,500,000.00',
  '06/09/2026 CHI TRA TIEN THUE VAN PHONG FT26249000002 8,750,000.00 0 53,750,000.00',
  'Closing Balance: 53,750,000.00',
].join('\n');

const ACB_STATEMENT_TEXT = [
  'NGAN HANG TMCP A CHAU (ACB)',
  'SO PHU TAI KHOAN TIEN GUI',
  'So tai khoan: 111222333',
  'So du dau ky: 20.000.000',
  'Ngay hieu luc  Ngay giao dich  Ma GD  Dien giai  Rut ra  Gui vao  So du',
  '10/09/2026 10/09/2026 ACB262530001 THU TIEN BAN HANG Q3 0 5.000.000 25.000.000',
  '11/09/2026 11/09/2026 ACB262540002 CHI MUA VAN PHONG PHAM 1.200.000 0 23.800.000',
  'So du cuoi ky: 23.800.000',
].join('\n');

const MB_STATEMENT_TEXT = [
  'MB BANK - NGAN HANG TMCP QUAN DOI',
  'BANG KE GIAO DICH TAI KHOAN',
  'STK: 00001112223334',
  'So du dau ky: 10.000.000',
  'STT Ngay GD So but toan Ghi no Ghi co So du Noi dung',
  '1 15/09/2026 09:15:00 FT2625800001 - 4.500.000 14.500.000 NHAN CHUYEN KHOAN KHACH HANG',
  'THANH TOAN DOT 1 THANG 09',
  '2 16/09/2026 14:20:10 FT2625900002 500.000 - 14.000.000 PHI CHUYEN TIEN LIEN NGAN HANG',
  'So du cuoi ky: 14.000.000',
].join('\n');

describe('pdf-bank-statement-parser', () => {
  it('parses VCB PDF statement with Vietnamese separators and verifies running balance', () => {
    const res = parseBankStatementText(VCB_STATEMENT_TEXT);
    expect(res.recognized).toBe(true);
    expect(res.tooMany).toBe(false);
    expect(res.bankCode).toBe('VCB');
    expect(res.accountNumber).toBe('0011000002');
    expect(res.openingBalance).toBe('100000000');
    expect(res.closingBalance).toBe('113200000');
    expect(res.balanceVerified).toBe(true);
    expect(res.balanceMismatchCount).toBe(0);
    expect(res.balanceMismatches).toEqual([]);
    expect(res.rows).toHaveLength(3);
    expect(res.rows[0]).toMatchObject({
      date: '2026-09-01',
      reference: '5201.12345',
      debit: '',
      credit: '15500000',
      balance: '115500000',
    });
    expect(res.rows[1]).toMatchObject({
      date: '2026-09-02',
      reference: '5201.12346',
      debit: '2250000.5',
      credit: '',
      balance: '113249999.5',
    });
    expect(res.rows[2]).toMatchObject({
      date: '2026-09-03',
      debit: '49999.5',
      credit: '',
      balance: '113200000',
    });
  });

  it('parses TCB PDF statement with international separators and FT references', () => {
    const res = parseBankStatementText(TCB_STATEMENT_TEXT);
    expect(res.recognized).toBe(true);
    expect(res.bankCode).toBe('TCB');
    expect(res.accountNumber).toBe('19011122233300');
    expect(res.openingBalance).toBe('50000000');
    expect(res.closingBalance).toBe('53750000');
    expect(res.balanceVerified).toBe(true);
    expect(res.balanceMismatchCount).toBe(0);
    expect(res.rows).toHaveLength(2);
    expect(res.rows[0]).toMatchObject({
      date: '2026-09-05',
      reference: 'FT26248000001',
      credit: '12500000',
      debit: '',
      balance: '62500000',
    });
    expect(res.rows[1]).toMatchObject({
      date: '2026-09-06',
      reference: 'FT26249000002',
      debit: '8750000',
      credit: '',
      balance: '53750000',
    });
  });

  it('parses ACB PDF statement with dual effective/transaction dates', () => {
    const res = parseBankStatementText(ACB_STATEMENT_TEXT);
    expect(res.recognized).toBe(true);
    expect(res.bankCode).toBe('ACB');
    expect(res.accountNumber).toBe('111222333');
    expect(res.openingBalance).toBe('20000000');
    expect(res.closingBalance).toBe('23800000');
    expect(res.balanceVerified).toBe(true);
    expect(res.balanceMismatchCount).toBe(0);
    expect(res.rows).toHaveLength(2);
    expect(res.rows[0]).toMatchObject({
      date: '2026-09-10',
      reference: 'ACB262530001',
      credit: '5000000',
      balance: '25000000',
    });
    expect(res.rows[1]).toMatchObject({
      date: '2026-09-11',
      reference: 'ACB262540002',
      debit: '1200000',
      balance: '23800000',
    });
  });

  it('parses MB Bank PDF statement with leading STT, timestamps, dash placeholders, and wrapped descriptions', () => {
    const res = parseBankStatementText(MB_STATEMENT_TEXT);
    expect(res.recognized).toBe(true);
    expect(res.bankCode).toBe('MB');
    expect(res.accountNumber).toBe('00001112223334');
    expect(res.openingBalance).toBe('10000000');
    expect(res.closingBalance).toBe('14000000');
    expect(res.balanceVerified).toBe(true);
    expect(res.balanceMismatchCount).toBe(0);
    expect(res.rows).toHaveLength(2);
    expect(res.rows[0]).toMatchObject({
      date: '2026-09-15',
      reference: 'FT2625800001',
      credit: '4500000',
      debit: '',
      balance: '14500000',
    });
    expect(res.rows[0]?.description).toContain('THANH TOAN DOT 1 THANG 09');
    expect(res.rows[1]).toMatchObject({
      date: '2026-09-16',
      reference: 'FT2625900002',
      debit: '500000',
      credit: '',
      balance: '14000000',
    });
  });

  it('falls back to GENERIC template for unknown banks and handles two-amount rows and newest-first order', () => {
    const genericText = [
      'SAO KE TAI KHOAN NGAN HANG ABC',
      'So tai khoan: 7778889990',
      'So du dau ky: 1.000.000',
      'Ngay giao dich  Dien giai  So tien  So du',
      '01/10/2026 Thu tien khach hang 500.000 1.500.000',
      '02/10/2026 Chi phi van chuyen 200.000 1.300.000',
      'So du cuoi ky: 1.300.000',
    ].join('\n');

    const res = parseBankStatementText(genericText);
    expect(res.recognized).toBe(true);
    expect(res.bankCode).toBe('GENERIC');
    expect(res.accountNumber).toBe('7778889990');
    expect(res.balanceVerified).toBe(true);
    expect(res.balanceMismatchCount).toBe(0);
    expect(res.rows[0]).toMatchObject({ credit: '500000', debit: '', balance: '1500000' });
    expect(res.rows[1]).toMatchObject({ debit: '200000', credit: '', balance: '1300000' });

    const newestFirstText = [
      'BANK STATEMENT',
      'Account No: 7778889990',
      'Date | Description | Debit | Credit | Balance',
      '2026-10-03 | Payment B | 100,000 | 0 | 1,400,000',
      '2026-10-02 | Deposit A | 0 | 500,000 | 1,500,000',
    ].join('\n');
    const rev = parseBankStatementText(newestFirstText);
    expect(rev.recognized).toBe(true);
    expect(rev.balanceVerified).toBe(true);
    expect(rev.balanceMismatchCount).toBe(0);

    // Newest-first 2-amount (Amount + Balance) statement with neutral descriptions (zero keyword hints):
    // must resolve debit/credit against the older neighbor's balance in chronological order.
    const newestFirstTwoAmounts = [
      'SAO KE TAI KHOAN',
      'So tai khoan: 7778889990',
      'So du dau ky: 1.000.000',
      'Ngay giao dich  Dien giai  So tien  So du',
      '03/10/2026 GIAO DICH SO 3 300.000 1.200.000',
      '02/10/2026 GIAO DICH SO 2 500.000 1.500.000',
      'So du cuoi ky: 1.200.000',
    ].join('\n');
    const revTwo = parseBankStatementText(newestFirstTwoAmounts);
    expect(revTwo.recognized).toBe(true);
    expect(revTwo.balanceVerified).toBe(true);
    expect(revTwo.balanceMismatchCount).toBe(0);
    // Row 0 (03/10, 1.5M -> 1.2M) is debit 300k; Row 1 (02/10, 1.0M -> 1.5M) is credit 500k.
    expect(revTwo.rows[0]).toMatchObject({ date: '2026-10-03', debit: '300000', credit: '', balance: '1200000' });
    expect(revTwo.rows[1]).toMatchObject({ date: '2026-10-02', debit: '', credit: '500000', balance: '1500000' });
  });

  it('flags corrupted running balance and closing balance mismatches with exact decimal.js expected values', () => {
    const corrupted = [
      'VIETCOMBANK',
      'SAO KE TAI KHOAN',
      'So tai khoan: 0011000002',
      'So du dau ky: 10.000.000',
      'Ngay GD | So CT | Ghi no | Ghi co | So du | Noi dung',
      '01/09/2026 | 5201.00001 | 0 | 2.000.000 | 12.000.000 | Thu tien',
      '02/09/2026 | 5201.00002 | 500.000 | 0 | 11.400.000 | Chi phi bi lech 100k',
      '03/09/2026 | 5201.00003 | 0 | 600.000 | 12.000.000 | Thu them',
      'So du cuoi ky: 12.500.000',
    ].join('\n');

    const res = parseBankStatementText(corrupted);
    expect(res.recognized).toBe(true);
    expect(res.balanceVerified).toBe(false);
    expect(res.balanceMismatchCount).toBe(2);
    expect(res.rows[1]?.balanceMismatch).toBe(true);
    expect(res.balanceMismatches[0]).toMatchObject({
      date: '2026-09-02',
      expectedBalance: '11500000',
      actualBalance: '11400000',
    });
    expect(res.balanceMismatches[1]).toMatchObject({
      date: '2026-09-03',
      expectedBalance: '12500000',
      actualBalance: '12000000',
    });
  });

  it('uses strict decimal.js arithmetic with zero float precision drift and rejects malformed amounts', () => {
    expect(parseBankStatementTextAmount('1.234.567')?.toFixed()).toBe('1234567');
    expect(parseBankStatementTextAmount('1.234.567,50')?.toFixed()).toBe('1234567.5');
    expect(parseBankStatementTextAmount('1,234,567.50')?.toFixed()).toBe('1234567.5');
    expect(parseBankStatementTextAmount('1,234,567.00 VND')?.toFixed()).toBe('1234567');
    expect(parseBankStatementTextAmount('1e5')).toBeNull();
    expect(parseBankStatementTextAmount('+-100')).toBeNull();
    expect(parseBankStatementTextAmount('5201.12345')).toBeNull();
    expect(parseBankStatementTextAmount('99999999999999999')).toBeNull();
    expect(parseBankStatementTextAmount('-')).toBeNull();

    // Classic IEEE-754 float drift case (0.1 + 0.2 !== 0.3 in JS Number) must pass cleanly via decimal.js.
    const precisionStmt = [
      'BANK STATEMENT',
      'Account No: 0011000002',
      'Opening Balance: 999,999,999,999.10',
      'Date | Description | Debit | Credit | Balance',
      '01/09/2026 | Precision check | 0 | 0.20 | 999,999,999,999.30',
      'Closing Balance: 999,999,999,999.30',
    ].join('\n');
    const res = parseBankStatementText(precisionStmt);
    expect(res.recognized).toBe(true);
    expect(res.balanceVerified).toBe(true);
    expect(res.rows[0]?.balance).toBe('999999999999.3');
  });

  it('rejects non-statement PDFs such as purchase VAT invoices and GNT tax receipts', () => {
    const vatInvoice = [
      'HOA DON GIA TRI GIA TANG',
      'Mau so: 1/001  Ky hieu: C26TAA',
      'Ngay 15/09/2026',
      'Don vi ban hang: CONG TY TNHH ALPHA',
      'So tai khoan: 0011000002 tai Vietcombank',
      'Tong tien thanh toan: 11.000.000 VND',
    ].join('\n');
    expect(parseBankStatementText(vatInvoice).recognized).toBe(false);

    const gntReceipt = [
      'GIAY NOP TIEN VAO NGAN SACH NHA NUOC',
      'Mau so: C1-02/NS',
      'Ngan hang trich no: Techcombank',
      'Ngay nop: 20/09/2026',
      'Tieu muc 1701  15.000.000',
    ].join('\n');
    expect(parseBankStatementText(gntReceipt).recognized).toBe(false);
    expect(detectPdfBankCode(VCB_STATEMENT_TEXT)).toBe('VCB');
    expect(detectPdfBankCode(TCB_STATEMENT_TEXT)).toBe('TCB');
    expect(detectPdfBankCode(ACB_STATEMENT_TEXT)).toBe('ACB');
    expect(detectPdfBankCode(MB_STATEMENT_TEXT)).toBe('MB');
  });

  it('enforces bounded row and text limits without hanging on pathological inputs', () => {
    const rows = Array.from({ length: 12 }, (_, idx) => {
      const day = String((idx % 28) + 1).padStart(2, '0');
      const bal = 1_000_000 + (idx + 1) * 100_000;
      return `${day}/09/2026 | REF${String(idx + 1).padStart(6, '0')} | 0 | 100,000 | ${bal} | Row ${idx + 1}`;
    });
    const overLimit = [
      'VIETCOMBANK',
      'SAO KE TAI KHOAN',
      'So tai khoan: 0011000002',
      'So du dau ky: 1,000,000',
      'Ngay GD | So CT | Ghi no | Ghi co | So du | Noi dung',
      ...rows,
    ].join('\n');

    const capped = parseBankStatementText(overLimit, { maxRows: 5 });
    expect(capped.recognized).toBe(true);
    expect(capped.tooMany).toBe(true);
    expect(capped.rows).toEqual([]);

    const oversized = `${' '.repeat(PDF_BANK_STATEMENT_MAX_TEXT_CHARS + 5000)}SAO KE`;
    const start = Date.now();
    const res = parseBankStatementText(oversized);
    expect(Date.now() - start).toBeLessThan(1000);
    expect(res.recognized).toBe(false);
  });

  it('ignores dates in statement titles, ignores counterparty STK in descriptions, parses multi-label balance lines, and skips malformed dated rows', () => {
    const tricky = [
      'VIETCOMBANK',
      'SAO KE TAI KHOAN 01.09.2026 - 30.09.2026',
      'So tai khoan: 0011000002',
      'So du dau ky: 10.000.000 VND | So du cuoi ky: 12.000.000 VND Trang 1',
      'Ngay GD | So CT | Ghi no | Ghi co | So du | Noi dung',
      '01/09/2026 | 5201.00001 | 0 | 2.000.000 | 12.000.000 | Chuyen tien den STK: 9998887776',
      '02/09/2026 | 5201.00002 | 500.000 | 500.000 | 12.000.000 | Dong loi ca no va co',
    ].join('\n');

    const res = parseBankStatementText(tricky);
    expect(res.recognized).toBe(true);
    expect(res.accountNumber).toBe('0011000002');
    expect(res.openingBalance).toBe('10000000');
    expect(res.closingBalance).toBe('12000000');
    // A skipped malformed dated row must invalidate balanceVerified.
    expect(res.balanceVerified).toBe(false);
    expect(res.rows).toHaveLength(1);
    expect(res.skippedRowCount).toBe(1);
    expect(res.rows[0]?.description).not.toContain('Dong loi ca no va co');

    // Missing owner account above table must NOT capture counterparty STK from transaction description.
    const noOwnerAccount = [
      'VIETCOMBANK',
      'SAO KE TAI KHOAN',
      'Ngay GD | So CT | Ghi no | Ghi co | So du | Noi dung',
      '01/09/2026 | 5201.00001 | 0 | 2.000.000 | 12.000.000 | Chuyen tien den STK: 9998887776',
    ].join('\n');
    expect(parseBankStatementText(noOwnerAccount).accountNumber).toBeNull();

    // A dated transaction whose description mentions "so du cuoi ky" must NOT be dropped as a summary line.
    const descMentionsBalance = [
      'VIETCOMBANK',
      'SAO KE TAI KHOAN',
      'So tai khoan: 0011000002',
      'So du dau ky: 10.000.000',
      'Ngay GD | So CT | Ghi no | Ghi co | So du | Noi dung',
      '01/09/2026 | 5201.00001 | 1.000.000 | 0 | 9.000.000 | Chuyen so du cuoi ky sang tai khoan tiet kiem',
      'So du cuoi ky: 9.000.000',
    ].join('\n');
    const balDescRes = parseBankStatementText(descMentionsBalance);
    expect(balDescRes.rows).toHaveLength(1);
    expect(balDescRes.balanceVerified).toBe(true);

    // Space-separated 2-amount statement without opening balance, explicit +/- sign, or hints must NOT guess debit.
    const ambiguousDir = [
      'SAO KE TAI KHOAN',
      'So tai khoan: 7778889990',
      'Ngay giao dich  Dien giai  So tien  So du',
      '01/09/2026 Transfer 100,000 1,500,000',
      '02/09/2026 Transfer -200,000 1,300,000',
    ].join('\n');
    const ambRes = parseBankStatementText(ambiguousDir);
    expect(ambRes.skippedRowCount).toBe(1);
    expect(ambRes.warnings.some((w) => w.includes('Could not determine debit/credit direction'))).toBe(true);
  });

  it('converts parsed PDF rows to BankStatementRow format cleanly', () => {
    const parsed = parseBankStatementText(VCB_STATEMENT_TEXT);
    const converted = pdfStatementFileRows(parsed.rows);
    expect(Array.isArray(converted)).toBe(true);
    if (Array.isArray(converted)) {
      expect(converted).toHaveLength(3);
      expect(converted[0]).toMatchObject({
        date: '2026-09-01',
        moneyIn: '15500000',
        moneyOut: '',
        balance: '115500000',
        reference: '5201.12345',
      });
    }
  });

  it('keeps dated transactions containing header words and supports non-leading delimited dateCol (#11043)', () => {
    const headerWordsInDesc = [
      'VIETCOMBANK',
      'SAO KE TAI KHOAN',
      'So tai khoan: 0011000002',
      'So du dau ky: 10.000.000',
      'So CT | Ngay GD | Ghi no | Ghi co | So du | Noi dung',
      'FT260001 | 01/09/2026 | 0 | 500.000 | 10.500.000 | Ngay doi soat so tien va so du tai khoan',
      'FT260002 | 02/09/2026 | 100.000 | 0 | 10.400.000 | Chuyen so du cuoi ky ve quy',
      'So du cuoi ky: 10.400.000',
    ].join('\n');

    const res = parseBankStatementText(headerWordsInDesc);
    expect(res.recognized).toBe(true);
    expect(res.rows).toHaveLength(2);
    expect(res.skippedRowCount).toBe(0);
    expect(res.balanceVerified).toBe(true);
    expect(res.rows[0]?.description).toContain('Ngay doi soat so tien va so du');
    expect(res.rows[1]?.description).toContain('Chuyen so du cuoi ky');

    // A malformed row whose date is in a non-leading delimited dateCol must be skipped (not merged into prior description).
    const malformedNonLeading = [
      'VIETCOMBANK',
      'SAO KE TAI KHOAN',
      'So tai khoan: 0011000002',
      'So du dau ky: 10.000.000',
      'So CT | Ngay GD | Ghi no | Ghi co | So du | Noi dung',
      'FT260001 | 01/09/2026 | 0 | 500.000 | 10.500.000 | Giao dich hop le',
      'FT260002 | 02/09/2026 | 100.000 | 100.000 | 10.500.000 | Dong loi khong duoc ghep vao mo ta truoc',
    ].join('\n');
    const malRes = parseBankStatementText(malformedNonLeading);
    expect(malRes.rows).toHaveLength(1);
    expect(malRes.skippedRowCount).toBe(1);
    expect(malRes.balanceVerified).toBe(false);
    expect(malRes.rows[0]?.description).not.toContain('Dong loi');
  });

  it('accepts 1-2 digit positive VND interest amounts and small labeled balances (#11043)', () => {
    const trailingInterest = [
      'TECHCOMBANK',
      'ACCOUNT STATEMENT',
      'Account Number: 19011122233300',
      'Opening Balance: 10,000,000',
      'Transaction Date  Details  Ref No  Debit  Credit  Balance',
      '30/09/2026 TRA LAI TIEN GUI KHONG KY HAN FT26273000001 0 45 10,000,045',
      '30/09/2026 TRA LAI BO SUNG FT26273000002 0 8 10,000,053',
      'Closing Balance: 10,000,053',
    ].join('\n');
    const trailingRes = parseBankStatementText(trailingInterest);
    expect(trailingRes.recognized).toBe(true);
    expect(trailingRes.rows).toHaveLength(2);
    expect(trailingRes.rows[0]).toMatchObject({ credit: '45', debit: '', balance: '10000045' });
    expect(trailingRes.rows[1]).toMatchObject({ credit: '8', debit: '', balance: '10000053' });
    expect(trailingRes.balanceVerified).toBe(true);

    const leadingSmallAccount = [
      'MB BANK',
      'BANG KE GIAO DICH TAI KHOAN',
      'STK: 00001112223334',
      'So du dau ky: 50 VND',
      'STT Ngay GD So but toan Ghi no Ghi co So du Noi dung',
      '1 30/09/2026 09:00:00 FT2627300001 - 35 85 TRA LAI TIEN GUI',
      'So du cuoi ky: 85 VND',
    ].join('\n');
    const leadingRes = parseBankStatementText(leadingSmallAccount);
    expect(leadingRes.recognized).toBe(true);
    expect(leadingRes.openingBalance).toBe('50');
    expect(leadingRes.closingBalance).toBe('85');
    expect(leadingRes.rows).toHaveLength(1);
    expect(leadingRes.rows[0]).toMatchObject({ credit: '35', debit: '', balance: '85' });
    expect(leadingRes.balanceVerified).toBe(true);

    // Dated opening-balance header above the table must still be extracted so first-row mismatches are caught.
    const datedOpeningMismatch = [
      'BANK STATEMENT',
      'Account No: 7778889990',
      '01/09/2026 Opening Balance: 10,000',
      'Date | Description | Debit | Credit | Balance',
      '02/09/2026 | Deposit | 0 | 500 | 12,000',
      '03/09/2026 | Deposit 2 | 0 | 500 | 12,500',
    ].join('\n');
    const datedOpenRes = parseBankStatementText(datedOpeningMismatch);
    expect(datedOpenRes.openingBalance).toBe('10000');
    expect(datedOpenRes.balanceVerified).toBe(false);
    expect(datedOpenRes.balanceMismatchCount).toBe(1);

    // Single-Amount column with detached minus sign ("- 45") must parse as DEBIT 45, never reversed as credit 45.
    const singleAmountDetached = [
      'BANK STATEMENT',
      'Account No: 7778889990',
      'Opening Balance: 1,000',
      'Date  Details  Amount  Balance',
      '01/09/2026 Fee - 45 955',
      'Closing Balance: 955',
    ].join('\n');
    const singleDetRes = parseBankStatementText(singleAmountDetached);
    expect(singleDetRes.rows).toHaveLength(1);
    expect(singleDetRes.rows[0]).toMatchObject({ debit: '45', credit: '', balance: '955' });
    expect(singleDetRes.balanceVerified).toBe(true);

    // Newest-first small-balance statement (< 100 VND) must keep both rows and verify chronologically.
    const newestFirstSmall = [
      'BANK STATEMENT',
      'Account No: 7778889990',
      'Opening Balance: 50',
      'Date  Details  Debit  Credit  Balance',
      '02/09/2026 Interest 2 0 10 95',
      '01/09/2026 Interest 1 0 35 85',
      'Closing Balance: 95',
    ].join('\n');
    const smallRevRes = parseBankStatementText(newestFirstSmall);
    expect(smallRevRes.rows).toHaveLength(2);
    expect(smallRevRes.skippedRowCount).toBe(0);
    expect(smallRevRes.balanceVerified).toBe(true);

    // Balance header mentioning a day ("ngay 01 thang 09") with no amount must not extract "1" as balance.
    const dayPhraseHeader = [
      'SAO KE TAI KHOAN',
      'So tai khoan: 7778889990',
      'So du dau ky ngay 01 thang 09',
      'Ngay GD | Ghi no | Ghi co | So du | Noi dung',
      '01/09/2026 | 0 | 500.000 | 1.500.000 | Thu tien',
      '02/09/2026 | 200.000 | 0 | 1.300.000 | Chi tien',
    ].join('\n');
    expect(parseBankStatementText(dayPhraseHeader).openingBalance).toBeNull();

    // Newest-first leading-amount layout with detached '-' must keep the minus sign on every row.
    const newestFirstLeadingDetached = [
      'BANK STATEMENT',
      'Account No: 7778889990',
      'Opening Balance: 1,000',
      'Date  Amount  Balance  Details',
      '02/09/2026 - 100 800 Fee 2',
      '01/09/2026 - 100 900 Fee 1',
      'Closing Balance: 800',
    ].join('\n');
    const leadRevRes = parseBankStatementText(newestFirstLeadingDetached);
    expect(leadRevRes.rows).toHaveLength(2);
    expect(leadRevRes.skippedRowCount).toBe(0);
    expect(leadRevRes.rows[0]).toMatchObject({ date: '2026-09-02', debit: '100', balance: '800' });
    expect(leadRevRes.rows[1]).toMatchObject({ date: '2026-09-01', debit: '100', balance: '900' });
    expect(leadRevRes.balanceVerified).toBe(true);

    // Dated balance summary row with non-leading delimited dateCol must be skipped without incrementing skippedRowCount.
    const delimitedDatedSummary = [
      'BANK STATEMENT',
      'Account No: 7778889990',
      'Reference | Date | Debit | Credit | Balance | Details',
      'Opening balance | 01/09/2026 | - | - | 1,000 |',
      'FT260001 | 02/09/2026 | 0 | 500 | 1,500 | Customer payment',
      'Closing balance | 02/09/2026 | - | - | 1,500 |',
    ].join('\n');
    const delimSumRes = parseBankStatementText(delimitedDatedSummary);
    expect(delimSumRes.openingBalance).toBe('1000');
    expect(delimSumRes.closingBalance).toBe('1500');
    expect(delimSumRes.rows).toHaveLength(1);
    expect(delimSumRes.skippedRowCount).toBe(0);
    expect(delimSumRes.balanceVerified).toBe(true);

    // Malformed dated row whose description starts with "Opening balance" AND has non-zero flows must NOT be silently dropped.
    const malformedDelimitedOpeningDesc = [
      'BANK STATEMENT',
      'Account No: 7778889990',
      'Opening Balance: 1,000',
      'Date | Details | Debit | Credit | Balance',
      '01/09/2026 | Customer payment | 0 | 500 | 1,500',
      '02/09/2026 | Opening balance adjustment | 100 | 100 | 1,500',
      'Closing Balance: 1,500',
    ].join('\n');
    const malOpenDelimRes = parseBankStatementText(malformedDelimitedOpeningDesc);
    expect(malOpenDelimRes.rows).toHaveLength(1);
    expect(malOpenDelimRes.skippedRowCount).toBe(1);
    expect(malOpenDelimRes.balanceVerified).toBe(false);

    const malformedSpaceOpeningDesc = [
      'BANK STATEMENT',
      'Account No: 7778889990',
      'Opening Balance: 1,000',
      'Date  Details  Debit  Credit  Balance',
      '01/09/2026 Customer payment 0 500 1,500',
      '02/09/2026 Opening balance adjustment 100 100 1,500',
      'Closing Balance: 1,500',
    ].join('\n');
    const malOpenSpaceRes = parseBankStatementText(malformedSpaceOpeningDesc);
    expect(malOpenSpaceRes.rows).toHaveLength(1);
    expect(malOpenSpaceRes.skippedRowCount).toBe(1);
    expect(malOpenSpaceRes.balanceVerified).toBe(false);

    // Two-column space-separated headers using "Withdrawal Amount / Deposit Amount" or "So tien no / So tien co" must stay 3-amount layouts.
    const withdrawalDepositHeader = [
      'BANK STATEMENT',
      'Account No: 7778889990',
      'Opening Balance: 1,000',
      'Date  Details  Withdrawal Amount  Deposit Amount  Balance',
      '01/09/2026 Transfer 100 0 900',
      '02/09/2026 Refund 0 50 950',
      'Closing Balance: 950',
    ].join('\n');
    const wdRes = parseBankStatementText(withdrawalDepositHeader);
    expect(wdRes.rows).toHaveLength(2);
    expect(wdRes.rows[0]).toMatchObject({ debit: '100', credit: '', balance: '900' });
    expect(wdRes.rows[1]).toMatchObject({ debit: '', credit: '50', balance: '950' });
    expect(wdRes.balanceVerified).toBe(true);

    const vnTwoAmountColsHeader = [
      'SAO KE TAI KHOAN',
      'So tai khoan: 7778889990',
      'So du dau ky: 1.000',
      'Ngày GD  Nội dung  Số tiền nợ  Số tiền có  Số dư',
      '01/09/2026 Chuyen khoan 100 0 900',
      'So du cuoi ky: 900',
    ].join('\n');
    const vnTwoRes = parseBankStatementText(vnTwoAmountColsHeader);
    expect(vnTwoRes.rows).toHaveLength(1);
    expect(vnTwoRes.rows[0]).toMatchObject({ debit: '100', credit: '', balance: '900' });
    expect(vnTwoRes.balanceVerified).toBe(true);

    // Newest-first trailing single-amount statements with detached '-' (< 100 VND and no-opening-balance) must keep all rows.
    const newestFirstTrailingSmall = [
      'BANK STATEMENT',
      'Account No: 7778889990',
      'Opening Balance: 1,000',
      'Date  Details  Amount  Balance',
      '02/09/2026 Fee 2 - 45 910',
      '01/09/2026 Fee 1 - 45 955',
      'Closing Balance: 910',
    ].join('\n');
    const trailSmallRes = parseBankStatementText(newestFirstTrailingSmall);
    expect(trailSmallRes.rows).toHaveLength(2);
    expect(trailSmallRes.skippedRowCount).toBe(0);
    expect(trailSmallRes.rows[0]).toMatchObject({ debit: '45', balance: '910' });
    expect(trailSmallRes.rows[1]).toMatchObject({ debit: '45', balance: '955' });
    expect(trailSmallRes.balanceVerified).toBe(true);

    const newestFirstTrailingNoOpening = [
      'BANK STATEMENT',
      'Account No: 7778889990',
      'Date  Details  Amount  Balance',
      '02/09/2026 Transfer - 100 800',
      '01/09/2026 Transfer - 100 900',
    ].join('\n');
    const trailNoOpenRes = parseBankStatementText(newestFirstTrailingNoOpening);
    expect(trailNoOpenRes.rows).toHaveLength(2);
    expect(trailNoOpenRes.skippedRowCount).toBe(0);
    expect(trailNoOpenRes.rows[0]).toMatchObject({ debit: '100', balance: '800' });
    expect(trailNoOpenRes.rows[1]).toMatchObject({ debit: '100', balance: '900' });
    expect(trailNoOpenRes.balanceVerified).toBe(true);
  });

  it('gates balanceVerified strictly on non-truncated, zero skipped rows, non-null balances, and full transition coverage (#11043)', () => {
    // 1. Single row without openingBalance cannot verify debit/credit even if closingBalance matches row balance.
    const singleNoOpening = [
      'VIETCOMBANK',
      'SAO KE TAI KHOAN',
      'So tai khoan: 0011000002',
      'Ngay GD | So CT | Ghi no | Ghi co | So du | Noi dung',
      '01/09/2026 | 5201.00001 | 0 | 2.000.000 | 12.000.000 | Thu tien',
      'So du cuoi ky: 12.000.000',
    ].join('\n');
    const singleRes = parseBankStatementText(singleNoOpening);
    expect(singleRes.recognized).toBe(true);
    expect(singleRes.rows).toHaveLength(1);
    expect(singleRes.balanceMismatchCount).toBe(0);
    expect(singleRes.balanceVerified).toBe(false);

    // 2. Missing balance on any row invalidates balanceVerified even when other transitions match.
    const missingBalRow = [
      'VIETCOMBANK',
      'SAO KE TAI KHOAN',
      'So tai khoan: 0011000002',
      'So du dau ky: 10.000.000',
      'Ngay GD | So CT | Ghi no | Ghi co | So du | Noi dung',
      '01/09/2026 | 5201.00001 | 0 | 2.000.000 | 12.000.000 | Thu tien 1',
      '02/09/2026 | 5201.00002 | 0 | 1.000.000 | - | Thu tien thieu so du',
      '03/09/2026 | 5201.00003 | 0 | 500.000 | 13.500.000 | Thu tien 3',
      'So du cuoi ky: 13.500.000',
    ].join('\n');
    const missingBalRes = parseBankStatementText(missingBalRow);
    expect(missingBalRes.rows).toHaveLength(3);
    expect(missingBalRes.rows[1]?.balance).toBeNull();
    expect(missingBalRes.balanceVerified).toBe(false);

    // 3. Truncated input invalidates balanceVerified even when parsed prefix transitions balance.
    const truncatedStmt = `${VCB_STATEMENT_TEXT}\n${' '.repeat(PDF_BANK_STATEMENT_MAX_TEXT_CHARS + 50)}`;
    const truncRes = parseBankStatementText(truncatedStmt);
    expect(truncRes.recognized).toBe(true);
    expect(truncRes.truncated).toBe(true);
    expect(truncRes.balanceVerified).toBe(false);
  });
});

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const bytes = this.blobs.get(key);
    if (!bytes) throw new Error('missing blob');
    return bytes;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

describe('readStatementFile PDF staging integration', () => {
  const ORG = '0190a000-0000-7000-8000-000000000001';
  const FILE = '0190a000-0000-7000-8000-0000000000f9';
  const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');

  const stagedOutcome: StatementStageOutcome = {
    outcome: 'staged',
    summary: {
      state: 'staged',
      accountNumber: '0011000002',
      accountMask: '******0002',
      bankAccount: '1121',
      legalEntityId: '0190a000-0000-7000-8000-0000000000e1',
      filename: 'sao-ke-vcb.pdf',
      lines: 3,
      newLines: 3,
      duplicateLines: 0,
      conflictLines: 0,
      conflictRows: [],
      feed: null,
      skippedRows: [],
      skippedRowCount: 0,
      from: '2026-09-01',
      to: '2026-09-03',
      totalIn: '15500000',
      totalOut: '2300000',
    },
  };

  function makeHarness(extractedText: string, outcome: StatementStageOutcome = stagedOutcome) {
    const store = new MemoryStore();
    const sha256 = sha256Hex(PDF_BYTES);
    store.blobs.set('pdf-key', PDF_BYTES);
    const executes: Array<{ name: string; input: Record<string, unknown> }> = [];
    const stages: Array<Record<string, unknown>> = [];
    const runtime = {
      query: async (name: string, input: Record<string, unknown>) => {
        if (name === 'finance.extraction.file') {
          return {
            id: FILE,
            filename: 'sao-ke-vcb.pdf',
            content_type: 'application/pdf',
            storage_key: 'pdf-key',
            generation: null,
            sha256,
            hasExtraction: false,
            due: true,
          };
        }
        if (name === 'finance.bank.statement_stage') {
          stages.push(input);
          return outcome;
        }
        throw new Error(`unexpected query ${name}`);
      },
      execute: async (name: string, input: Record<string, unknown>) => {
        executes.push({ name, input });
        return {};
      },
    } as unknown as Runtime;
    const extract: ExtractClient = {
      extract: async (kind) => {
        expect(kind).toBe('pdf_text');
        return { ok: true, kind: 'pdf_text', text: extractedText, pages: 1 } as never;
      },
    };
    return {
      executes,
      stages,
      run: () => readStatementFile({ runtime, store, extract }, ORG, FILE),
    };
  }

  it('stages a recognized VCB PDF bank statement for human review without auto-posting vouchers', async () => {
    const h = makeHarness(VCB_STATEMENT_TEXT);
    expect(await h.run()).toEqual({ handled: true });
    expect(h.stages).toHaveLength(1);
    expect(h.stages[0]).toMatchObject({
      fileId: FILE,
      accountNumber: '0011000002',
    });
    expect(h.executes.map((e) => e.name)).toEqual(['kernel.extraction.record']);
    expect(h.executes[0]?.input).toMatchObject({
      fileId: FILE,
      status: 'done',
      proposal: null,
      statement: true,
    });
    expect(String(h.executes[0]?.input['summary'])).toContain('Sao kê PDF (VCB)');
    expect(String(h.executes[0]?.input['summary'])).not.toContain('lệch số dư');
  });

  it('surfaces a running-balance warning in the staged summary when PDF balance has mismatches', async () => {
    const broken = VCB_STATEMENT_TEXT.replace('113.249.999,50', '113.000.000,00');
    const h = makeHarness(broken);
    expect(await h.run()).toEqual({ handled: true });
    expect(String(h.executes[0]?.input['summary'])).toContain('cảnh báo lệch số dư lũy kế');
  });

  it('refuses truncated PDF statements instead of staging an incomplete subset of rows', async () => {
    const padded = `${VCB_STATEMENT_TEXT}\n${' '.repeat(EXTRACT_LIMITS.maxTextChars)}`;
    const h = makeHarness(padded);
    expect(await h.run()).toEqual({ handled: true });
    expect(h.stages).toEqual([]);
    expect(h.executes[0]?.input).toMatchObject({ status: 'failed' });
    expect(String(h.executes[0]?.input['error'])).toContain('bị cắt bớt');
  });

  it('returns handled: false for non-statement invoice PDFs so invoice extraction continues unchanged', async () => {
    const h = makeHarness('HOA DON GIA TRI GIA TANG\nMau so: 1/001\nKy hieu: C26TAA\nTong cong: 5.500.000 VND');
    expect(await h.run()).toEqual({ handled: false });
    expect(h.stages).toEqual([]);
    expect(h.executes).toEqual([]);
  });
});
