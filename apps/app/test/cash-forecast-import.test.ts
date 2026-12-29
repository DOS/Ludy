// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for client-side CSV/TSV/XLSX cash-forecast schedule parsing, PII masking, heuristic column mapping,
// decimal.js amount/date validation, malformed CSV handling, and DESIGN.md 1.1 no-Ly-chat checks (#13683).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  applyAiColumnAssignments,
  buildMaskedImportColumns,
  guessCashForecastColumnMapping,
  maskScheduleSample,
  parseCashForecastImportRows,
  parseImportAmount,
  parseImportDate,
  parseScheduleCsvText,
} from '../src/lib/cash-forecast-import.ts';

describe('parseScheduleCsvText (#13683)', () => {
  it('parses UTF-8 BOM, semicolon/comma/tab delimiters, and quoted fields with escaped quotes', () => {
    const csv = '\uFEFF"Nội dung";"Số tiền";"Ngày";"Chiều tiền"\n"Thuê văn phòng ""Q4""";"15.000.000";"20/10/2026";"Chi"\n"Thu khách A, đợt 1";"25.000.000";"25/10/2026";"Thu"';
    const res = parseScheduleCsvText(csv);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.table.headers).toEqual(['Nội dung', 'Số tiền', 'Ngày', 'Chiều tiền']);
    expect(res.table.rows).toHaveLength(2);
    expect(res.table.rows[0]?.[0]).toBe('Thuê văn phòng "Q4"');
    expect(res.table.rows[1]?.[0]).toBe('Thu khách A, đợt 1');
    expect(res.table.truncated).toBe(false);
  });

  it('rejects empty files and malformed CSVs with unclosed quotes', () => {
    expect(parseScheduleCsvText('   \n  ')).toEqual({ ok: false, error: 'empty' });
    expect(parseScheduleCsvText('Name,Amount,Date\n')).toEqual({ ok: false, error: 'empty' });
    expect(parseScheduleCsvText('Name,Amount,Date\n"Unclosed,1000,2026-10-20')).toEqual({
      ok: false,
      error: 'unterminated_quote',
    });
  });

  it('rejects unquoted comma-separated overflow rows instead of padding extra headers (#13748)', () => {
    expect(parseScheduleCsvText('label,date,amount\nRent,2026-12-31,1,500,000')).toEqual({
      ok: false,
      error: 'row_column_overflow',
    });
    expect(parseScheduleCsvText('label,date,amount\n\nRent,2026-12-31,1,500,000')).toEqual({
      ok: false,
      error: 'row_column_overflow',
    });
    // Trailing blank header cells must not widen headerWidth and let unquoted amounts pass as `1`.
    expect(parseScheduleCsvText('label,date,amount,,\nRent,2026-12-31,1,500,000')).toEqual({
      ok: false,
      error: 'row_column_overflow',
    });
    expect(parseScheduleCsvText('label,date,amount,\nRent,2026-12-31,1,500')).toEqual({
      ok: false,
      error: 'row_column_overflow',
    });
    // Trailing blank header cells with matching blank data cells still parse cleanly.
    const paddedBoth = parseScheduleCsvText('label,date,amount,,\nRent,2026-12-31,1500000,,');
    expect(paddedBoth.ok).toBe(true);
    if (!paddedBoth.ok) return;
    expect(paddedBoth.table.headers).toEqual(['label', 'date', 'amount']);
    expect(paddedBoth.table.rows).toEqual([['Rent', '2026-12-31', '1500000']]);
    // Trailing blank optional columns must not hide an unquoted amount split.
    expect(parseScheduleCsvText('label,date,amount,note\nRent,2026-12-31,500,000,')).toEqual({
      ok: false,
      error: 'row_column_overflow',
    });
    expect(parseScheduleCsvText('label,date,amount,note,ref\nRent,2026-12-31,1,500,000,,')).toEqual({
      ok: false,
      error: 'row_column_overflow',
    });
    expect(parseScheduleCsvText('label,date,amount,end date\nRent,2026-12-31,500,000,')).toEqual({
      ok: false,
      error: 'row_column_overflow',
    });
    // Padded title-banner rows with fewer than 3 named cells keep their full width.
    const titleBanner = parseScheduleCsvText('Plan,,\nRent,2026-12-31,1500000');
    expect(titleBanner.ok).toBe(true);
    // Unpadded single-cell title banner above a real header row is skipped so row 2 becomes the header.
    const unpaddedBanner = parseScheduleCsvText('Plan 2026\nlabel,date,amount\nRent,2026-12-31,1500000');
    expect(unpaddedBanner.ok).toBe(true);
    if (!unpaddedBanner.ok) return;
    expect(unpaddedBanner.table.headers).toEqual(['label', 'date', 'amount']);
    expect(unpaddedBanner.table.rows).toEqual([['Rent', '2026-12-31', '1500000']]);
    expect(unpaddedBanner.table.rowNumbers).toEqual([3]);
    // Single-column header followed by an unquoted overflow data row still rejects instead of promoting data as header.
    expect(parseScheduleCsvText('label\nRent,2026-12-31,1,500,000')).toEqual({
      ok: false,
      error: 'row_column_overflow',
    });
    // Non-empty column past a 32-column header is rejected.
    const headers32 = Array.from({ length: 32 }, (_, i) => `C${i + 1}`).join(',');
    const row33 = `${Array.from({ length: 32 }, (_, i) => `v${i + 1}`).join(',')},overflow`;
    expect(parseScheduleCsvText(`${headers32}\n${row33}`)).toEqual({
      ok: false,
      error: 'row_column_overflow',
    });
    // Well-formed 33-column CSV (matching header width) slices to 32 columns instead of failing with row_column_overflow.
    const headers33 = Array.from({ length: 33 }, (_, i) => `C${i + 1}`).join(',');
    const wideOk = parseScheduleCsvText(`${headers33}\n${row33}`);
    expect(wideOk.ok).toBe(true);
    if (!wideOk.ok) return;
    expect(wideOk.table.headers).toHaveLength(32);
    expect(wideOk.table.rows[0]).toHaveLength(32);
    // Quoted formatted amounts continue to parse cleanly with exact header width.
    const quoted = parseScheduleCsvText('label,date,amount\nRent,2026-12-31,"1,500,000"');
    expect(quoted.ok).toBe(true);
    if (!quoted.ok) return;
    expect(quoted.table.headers).toEqual(['label', 'date', 'amount']);
    expect(quoted.table.rows).toEqual([['Rent', '2026-12-31', '1,500,000']]);
    const preview = parseCashForecastImportRows(
      quoted.table,
      guessCashForecastColumnMapping(quoted.table.headers),
      { direction: 'out', category: 'rent', recurrence: 'once' },
      'VND',
    );
    expect(preview.validCount).toBe(1);
    expect(preview.rows[0]?.payload?.amount).toBe('1500000');
  });

  it('caps parsed data rows at 1,000 and marks truncated=true', () => {
    const lines = ['Name,Amount,Date', ...Array.from({ length: 1005 }, (_, i) => `Item ${i},1000,2026-10-20`)];
    const res = parseScheduleCsvText(lines.join('\n'));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.table.rows).toHaveLength(1000);
    expect(res.table.truncated).toBe(true);
  });
});

describe('heuristic column matching & PII masking (#13683)', () => {
  it('guesses bilingual VI/EN headers deterministically with AI off without colliding End Date and Date', () => {
    expect(guessCashForecastColumnMapping(['Nội dung', 'Số tiền', 'Ngày bắt đầu', 'Ngày kết thúc', 'Chiều tiền', 'Nhóm', 'Chu kỳ'])).toEqual({
      label: 0,
      amount: 1,
      firstDate: 2,
      endDate: 3,
      direction: 4,
      category: 5,
      recurrence: 6,
    });
    expect(guessCashForecastColumnMapping(['End Date', 'Description', 'Amount', 'Due Date'])).toEqual({
      label: 1,
      amount: 2,
      firstDate: 3,
      endDate: 0,
      direction: null,
      category: null,
      recurrence: null,
    });
    // UI's own Vietnamese column labels: 'Loại' -> category, 'Chiều tiền' -> direction.
    expect(guessCashForecastColumnMapping(['Tên khoản', 'Loại', 'Chiều tiền', 'Số tiền', 'Ngày'])).toEqual({
      label: 0,
      category: 1,
      direction: 2,
      amount: 3,
      firstDate: 4,
      recurrence: null,
      endDate: null,
    });
    // Short token 'han' must NOT falsely match inside 'Khách hàng', 'Thành tiền', or 'Ngân hàng'.
    const tricky = guessCashForecastColumnMapping(['Khách hàng', 'Thành tiền', 'Ngân hàng']);
    expect(tricky.firstDate).toBeNull();
  });

  it('prefers header-row delimiter over commas inside data amounts', () => {
    const csv = [
      'Nội dung;Số tiền;Ngày',
      'A;1,500,000,000;2026-10-20',
      'B;2,500,000,000;2026-10-21',
      'C;3,500,000,000;2026-10-22',
      'D;4,500,000,000;2026-10-23',
    ].join('\n');
    const res = parseScheduleCsvText(csv);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.table.headers).toEqual(['Nội dung', 'Số tiền', 'Ngày']);
    expect(res.table.rows[0]?.[1]).toBe('1,500,000,000');
  });

  it('masks unrecognized headers containing PII (emails, phones, personal names, or title banners) before calling AI', () => {
    const withPhone = parseScheduleCsvText('Nguyễn Văn A,owner@example.com,0912345678,Số tiền\nItem,x@y.z,0987654321,15000000');
    expect(withPhone.ok).toBe(true);
    if (!withPhone.ok) return;
    const maskedPhone = buildMaskedImportColumns(withPhone.table);
    // Phone number triggers data-row detection, masking every cell in row 1.
    expect(maskedPhone[3]?.header).toBe('aa aaaa');
    expect(JSON.stringify(maskedPhone)).not.toContain('Nguyễn Văn A');
    expect(JSON.stringify(maskedPhone)).not.toContain('owner@example.com');
    expect(JSON.stringify(maskedPhone)).not.toContain('0912345678');

    const withEmailAndName = parseScheduleCsvText('Nguyễn Văn A,owner@example.com,Số tiền\nItem,x@y.z,15000000');
    expect(withEmailAndName.ok).toBe(true);
    if (!withEmailAndName.ok) return;
    const masked = buildMaskedImportColumns(withEmailAndName.table);
    expect(JSON.stringify(masked)).not.toContain('Nguyễn Văn A');
    expect(JSON.stringify(masked)).not.toContain('owner@example.com');
    expect(masked[2]?.header).toBe('Số tiền');
  });

  it('masks row 1 when a headerless CSV contains date or amount values so zero raw data leaves the browser', () => {
    const parsed = parseScheduleCsvText('Công ty ABC,25000000,2026-10-20\nTrả lương T10,12000000,2026-10-25');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const masked = buildMaskedImportColumns(parsed.table);
    expect(JSON.stringify(masked)).not.toContain('Công ty ABC');
    expect(JSON.stringify(masked)).not.toContain('25000000');
    expect(JSON.stringify(masked)).not.toContain('2026-10-20');
  });

  it('masks sample values including decomposed NFD Vietnamese combining marks so zero raw labels or amounts leave the browser', () => {
    expect(maskScheduleSample('Nguyễn Văn A - 15.000.000')).toBe('aaaaaa aaa a - 9');
    expect(maskScheduleSample('Nguyễn Văn A'.normalize('NFD'))).toBe('aaaaaa aaa a');
    const parsed = parseScheduleCsvText('Tên,Tiền,Ngày\nCông ty ABC,25000000,2026-10-20\nTrả lương T10,12000000,2026-10-25');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const masked = buildMaskedImportColumns(parsed.table);
    expect(masked[0]).toEqual({ index: 0, header: 'Tên', samples: ['aaaa aa aaa', 'aaa aaaaa a99'] });
    expect(masked[1]).toEqual({ index: 1, header: 'Tiền', samples: ['99999999', '99999999'] });
    expect(JSON.stringify(masked)).not.toContain('Công ty ABC');
    expect(JSON.stringify(masked)).not.toContain('25000000');
  });

  it('applies valid AI assignments safely and clears conflicting previous pointers', () => {
    const start = {
      label: 0,
      amount: 1,
      firstDate: 2,
      direction: null,
      category: null,
      recurrence: null,
      endDate: null,
    };
    const next = applyAiColumnAssignments(
      start,
      [
        { index: 1, field: 'direction' },
        { index: 3, field: 'amount' },
        { index: 99, field: 'category' },
      ],
      4,
    );
    expect(next.direction).toBe(1);
    expect(next.amount).toBe(3);
    expect(next.category).toBeNull();
  });
});

describe('date, amount, and row validation (#13683)', () => {
  it('parses ISO, DMY, and Excel serial dates while rejecting invalid calendar dates', () => {
    expect(parseImportDate('2026-10-20')).toBe('2026-10-20');
    expect(parseImportDate('20/10/2026')).toBe('2026-10-20');
    expect(parseImportDate('05-11-2026')).toBe('2026-11-05');
    // Excel serial 46315 = 2026-10-20 (1900 date system); 44853 = 2026-10-20 (1904 Mac Excel date system).
    expect(parseImportDate('46315')).toBe('2026-10-20');
    expect(parseImportDate('44853', true)).toBe('2026-10-20');
    expect(parseImportDate('2026-02-30')).toBeNull();
    expect(parseImportDate('32/01/2026')).toBeNull();
  });

  it('parses VND whole amounts and USD/EUR decimal amounts accurately without 1000x grouping corruption', () => {
    expect(parseImportAmount('15.000.000 đ', 'VND')).toEqual({ amount: '15000000', negative: false, explicitPositive: false });
    expect(parseImportAmount('15,000,000', 'VND')).toEqual({ amount: '15000000', negative: false, explicitPositive: false });
    expect(parseImportAmount('-5.000.000', 'VND')).toEqual({ amount: '5000000', negative: true, explicitPositive: false });
    expect(parseImportAmount('+5.000.000', 'VND')).toEqual({ amount: '5000000', negative: false, explicitPositive: true });
    expect(parseImportAmount('1,250.50 USD', 'USD')).toEqual({ amount: '1250.5', negative: false, explicitPositive: false });
    expect(parseImportAmount('1.250,50', 'EUR')).toEqual({ amount: '1250.5', negative: false, explicitPositive: false });
    // Zero-decimal currencies (VND) accept 1..3 digit thousands grouping ("15.000" -> 15000).
    expect(parseImportAmount('15.000', 'VND', 'text')).toEqual({ amount: '15000', negative: false, explicitPositive: false });
    // Mixed-separator decimal currency values ("1,500.00" USD / "1.500,00" EUR) parse unambiguously.
    expect(parseImportAmount('1,500.00', 'USD', 'text')).toEqual({ amount: '1500', negative: false, explicitPositive: false });
    expect(parseImportAmount('1.500,00', 'EUR', 'text')).toEqual({ amount: '1500', negative: false, explicitPositive: false });
    // On decimal currencies, single separator + 3 digits ("1,500", "1.500", "25,000") is ambiguous between 1.5 and 1500: reject fail-closed.
    expect(parseImportAmount('1,500', 'USD', 'text')).toBeNull();
    expect(parseImportAmount('25,000', 'USD', 'text')).toBeNull();
    expect(parseImportAmount('1.500', 'USD', 'text')).toBeNull();
    expect(parseImportAmount('1.500', 'EUR', 'text')).toBeNull();
    // Native XLSX numeric cells always treat '.' as decimal, clean IEEE-754 float noise, and expand scientific notation.
    expect(parseImportAmount('1500.5', 'USD', 'number')).toEqual({ amount: '1500.5', negative: false, explicitPositive: false });
    expect(parseImportAmount('1500.00', 'USD', 'number')).toEqual({ amount: '1500', negative: false, explicitPositive: false });
    expect(parseImportAmount('1234.5599999999999', 'USD', 'number')).toEqual({ amount: '1234.56', negative: false, explicitPositive: false });
    expect(parseImportAmount('1.5E7', 'VND', 'number')).toEqual({ amount: '15000000', negative: false, explicitPositive: false });
    expect(parseImportAmount('999999999999999', 'VND', 'number')).toEqual({ amount: '999999999999999', negative: false, explicitPositive: false });
    expect(parseImportAmount('1e14', 'VND', 'number')).toEqual({ amount: '100000000000000', negative: false, explicitPositive: false });
    expect(parseImportAmount('0.9999999999999999', 'VND', 'number')).toEqual({ amount: '1', negative: false, explicitPositive: false });
    expect(parseImportAmount('0.009999999999999999', 'USD', 'number')).toEqual({ amount: '0.01', negative: false, explicitPositive: false });
    // Guard extreme Excel numeric exponents before Decimal.toFixed() so they fail fast (#13748).
    expect(parseImportAmount('1e300', 'VND', 'number')).toBeNull();
    expect(parseImportAmount('1e-300', 'USD', 'number')).toBeNull();
    expect(parseImportAmount('1e10000000', 'VND', 'number')).toBeNull();
    expect(parseImportAmount('1e15', 'VND', 'number')).toBeNull();
    expect(parseImportAmount('0.0001', 'USD', 'number')).toBeNull();
    // Reject explicit currency suffixes that disagree with the org's book currency.
    expect(parseImportAmount('1,500 USD', 'VND', 'text')).toBeNull();
    expect(parseImportAmount('15.000.000 đ', 'USD', 'text')).toBeNull();
    // Reject malformed mixed-separator grouping.
    expect(parseImportAmount('12,34.56', 'USD', 'text')).toBeNull();
    expect(parseImportAmount('12.34,56', 'EUR', 'text')).toBeNull();
    // Ambiguous >= 4 integer digits + 3 trailing digits or zero-prefixed "0.500" on text cells are rejected.
    expect(parseImportAmount('1000.000', 'VND', 'text')).toBeNull();
    expect(parseImportAmount('0.500', 'USD', 'text')).toBeNull();
    expect(parseImportAmount('0', 'VND')).toBeNull();
    expect(parseImportAmount('100.5', 'VND')).toBeNull();
    expect(parseImportAmount('abc', 'VND')).toBeNull();
  });

  it('supports + and - direction symbols and signed schedules without a direction column', () => {
    const withSymbols = parseScheduleCsvText('Name,Amount,Date,Direction\nReceipt,5000000,2026-10-20,+\nExpense,3000000,2026-10-21,-');
    expect(withSymbols.ok).toBe(true);
    if (!withSymbols.ok) return;
    const symPreview = parseCashForecastImportRows(withSymbols.table, guessCashForecastColumnMapping(withSymbols.table.headers), { direction: 'out', category: 'other', recurrence: 'once' }, 'VND');
    expect(symPreview.rows[0]?.payload?.direction).toBe('in');
    expect(symPreview.rows[1]?.payload?.direction).toBe('out');

    const signedOnly = parseScheduleCsvText('Name,Amount,Date\nReceipt,+5000000,2026-10-20\nUnsigned receipt,2000000,2026-10-21\nExpense,-3000000,2026-10-22');
    expect(signedOnly.ok).toBe(true);
    if (!signedOnly.ok) return;
    const signedPreview = parseCashForecastImportRows(signedOnly.table, guessCashForecastColumnMapping(signedOnly.table.headers), { direction: 'out', category: 'other', recurrence: 'once' }, 'VND');
    expect(signedPreview.rows[0]?.payload?.direction).toBe('in');
    expect(signedPreview.rows[1]?.payload?.direction).toBe('in');
    expect(signedPreview.rows[2]?.payload?.direction).toBe('out');
  });

  it('distinguishes accented Vietnamese Thuê (rent) from Thuế (tax) and rejects ambiguous unaccented thue', () => {
    const csv = [
      'Nội dung,Số tiền,Ngày,Nhóm',
      'Văn phòng,15000000,2026-10-20,Thuê',
      'Thuế GTGT,8000000,2026-10-20,Thuế',
      'Không rõ,5000000,2026-10-20,thue',
    ].join('\n');
    const parsed = parseScheduleCsvText(csv);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const preview = parseCashForecastImportRows(parsed.table, guessCashForecastColumnMapping(parsed.table.headers), { direction: 'out', category: 'other', recurrence: 'once' }, 'VND');
    expect(preview.rows[0]?.payload?.category).toBe('rent');
    expect(preview.rows[1]?.payload?.category).toBe('tax');
    expect(preview.rows[2]?.valid).toBe(false);
    expect(preview.rows[2]?.errors).toContain('invalid_category');
  });

  it('preserves exact source spreadsheet row numbers across blank rows and infers outflow when direction cell is blank', () => {
    const csv = 'Name,Amount,Date,Direction\n\nLoan payment,-3500000,2026-10-20,\nBad row,abc,2026-10-21,';
    const parsed = parseScheduleCsvText(csv);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const preview = parseCashForecastImportRows(parsed.table, guessCashForecastColumnMapping(parsed.table.headers), { direction: 'in', category: 'loan', recurrence: 'once' }, 'VND');
    expect(preview.rows[0]?.rowNo).toBe(3);
    expect(preview.rows[0]?.payload?.direction).toBe('out');
    expect(preview.rows[0]?.payload?.amount).toBe('3500000');
    expect(preview.rows[1]?.rowNo).toBe(4);
    expect(preview.rows[1]?.valid).toBe(false);
  });

  it('validates mixed valid/malformed CSV rows cleanly for AI-off preview before saving', () => {
    const csv = [
      'Nội dung,Số tiền,Ngày,Chiều tiền,Nhóm,Chu kỳ,Ngày kết thúc',
      'Thuê văn phòng,15.000.000,20/10/2026,Chi,Tiền thuê,Hàng tháng,31/12/2026',
      'Thu khách hàng,-5000000,21/10/2026,Thu,Khác,Một lần,',
      ',1000000,22/10/2026,Chi,Khác,Một lần,',
      'Sai ngày,1000000,31/02/2026,Chi,Khác,Một lần,',
      'Kết thúc sớm,1000000,25/10/2026,Chi,Khác,Hàng tháng,20/10/2026',
      'Thu dịch vụ,20.000.000,28/10/2026,Thu,Khác,Một lần,',
    ].join('\n');
    const parsed = parseScheduleCsvText(csv);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const mapping = guessCashForecastColumnMapping(parsed.table.headers);
    const preview = parseCashForecastImportRows(parsed.table, mapping, { direction: 'out', category: 'other', recurrence: 'once' }, 'VND');

    expect(preview.validCount).toBe(2);
    expect(preview.invalidCount).toBe(4);
    expect(preview.outflowTotal).toBe('15000000');
    expect(preview.inflowTotal).toBe('20000000');
    expect(preview.rows[0]?.payload).toEqual({
      label: 'Thuê văn phòng',
      amount: '15000000',
      firstDate: '2026-10-20',
      direction: 'out',
      category: 'rent',
      recurrence: 'monthly',
      endDate: '2026-12-31',
    });
    expect(preview.rows[1]?.errors).toContain('invalid_amount');
    expect(preview.rows[2]?.errors).toContain('missing_label');
    expect(preview.rows[3]?.errors).toContain('invalid_date');
    expect(preview.rows[4]?.errors).toContain('end_before_first');
    expect(preview.rows[4]?.rawEndDate).toBe('20/10/2026');
  });

  it('infers outflow from negative amount when direction column is unmapped', () => {
    const parsed = parseScheduleCsvText('Name,Amount,Date\nLoan repayment,-3500000,2026-10-20');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const mapping = guessCashForecastColumnMapping(parsed.table.headers);
    const preview = parseCashForecastImportRows(parsed.table, mapping, { direction: 'in', category: 'loan', recurrence: 'once' }, 'VND');
    expect(preview.validCount).toBe(1);
    expect(preview.rows[0]?.payload?.direction).toBe('out');
    expect(preview.rows[0]?.payload?.amount).toBe('3500000');
    expect(preview.outflowTotal).toBe('3500000');
    expect(preview.inflowTotal).toBe('0');
  });

  it('contains zero coworker chat buttons or Ask Ly copy in the import dialog (DESIGN.md 1.1)', () => {
    const dialogSrc = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../src/components/cash-forecast-import-dialog.tsx'),
      'utf8',
    );
    expect(dialogSrc).not.toMatch(/Hỏi Ly|Ask Ly|Nhờ Ly/i);
    expect(dialogSrc).toContain('orpc.financeCashForecast.setItem.call');
    expect(dialogSrc).not.toContain('orpc.financeCashForecast.key()');
  });
});
