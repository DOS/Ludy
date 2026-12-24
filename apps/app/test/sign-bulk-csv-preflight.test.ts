// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR accessibility tests for Bulk Send CSV Pre-Flight Dry-Run & 1-Click Row Cleanup (#12412).
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it } from 'vitest';
import { SignBulkPreflightPanel } from '../src/components/sign/SignBulkPreflightPanel.tsx';
import {
  analyzeBulkPreflight,
  buildPreflightErrorRowsCsv,
  cleanBulkDraftRows,
  cleanBulkParsedTable,
  escapePreflightCsvCell,
  hasExtraWhitespace,
} from '../src/features/sign/bulk-csv-preflight.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { ParsedCsv } from '../src/lib/contact-csv.ts';
import {
  buildMappedBulkDraftRows,
  parseBulkSpreadsheetFile,
  type BulkDraftRowInput,
  type BulkTargetField,
} from '../src/lib/sign-bulk-csv.ts';

function collectLeafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v as Record<string, unknown>, path));
    } else {
      keys.push(path);
    }
  }
  return keys.sort();
}

function collectLeafValues(obj: Record<string, unknown>): string[] {
  const values: string[] = [];
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      values.push(...collectLeafValues(v as Record<string, unknown>));
    } else if (typeof v === 'string') {
      values.push(v);
    }
  }
  return values;
}

describe('bulk-csv-preflight pure analyzer & 1-click cleanup (#12412)', () => {
  it('detects extra whitespace including leading/trailing, repeated spaces, and zero-width chars', () => {
    expect(hasExtraWhitespace('  Nguyen Van An')).toBe(true);
    expect(hasExtraWhitespace('an@example.com ')).toBe(true);
    expect(hasExtraWhitespace('Nguyen  Van   An')).toBe(true);
    expect(hasExtraWhitespace('\u200Ban@example.com')).toBe(true);
    expect(hasExtraWhitespace('Nguyen Van An')).toBe(false);
    expect(hasExtraWhitespace('')).toBe(false);
    // Merge values allow intentional newlines, but still flag outer whitespace
    expect(hasExtraWhitespace('Line 1\nLine 2', true)).toBe(false);
    expect(hasExtraWhitespace('  Line 1\nLine 2  ', true)).toBe(true);
  });

  it('flags case-insensitive duplicates, extra whitespace, malformed emails, and missing fields', () => {
    const table: ParsedCsv = {
      header: ['Họ và tên', 'Email', 'SĐT', 'ten_cong_ty'],
      rows: [
        ['  Nguyễn Văn An  ', ' AN@Example.com ', '0901234567', ' Công ty An Phát '],
        ['Trần Thị Bình', 'an@example.com', '0912345678', 'Công ty Bình Minh'],
        ['Lê Cường', 'not-an-email', '0923456789', 'Công ty C'],
        ['', '', '0934567890', ''],
        ['Phạm Dũng', 'dung@example.com', '0945678901', 'Công ty {{signature}} D'],
      ],
    };
    const mapping: (BulkTargetField | null)[] = ['name', 'email', 'phone', 'var:ten_cong_ty'];
    const draftRows = buildMappedBulkDraftRows(table, mapping, ['ten_cong_ty']);

    const report = analyzeBulkPreflight({
      rows: draftRows,
      rawTable: table,
      columnMapping: mapping,
      deliveryMode: 'email',
      requireEmailOtp: false,
      mergeVariables: ['ten_cong_ty'],
      requireMergeValues: true,
    });

    expect(report.totalRows).toBe(5);
    expect(report.readyRows).toBe(2);
    expect(report.errorRows).toBe(3);
    expect(report.warningRows).toBe(2);
    expect(report.duplicateEmailRows).toBe(1);
    expect(report.extraWhitespaceRows).toBe(1);
    expect(report.extraWhitespaceCellCount).toBe(3);
    expect(report.invalidEmailRows).toBe(1);
    expect(report.missingEmailRows).toBe(1);
    expect(report.missingNameRows).toBe(1);
    expect(report.missingMergeVarRows).toBe(1);
    expect(report.missingRequiredColumns).toEqual([]);
    expect(report.canAutoClean).toBe(true);
    expect(report.hasBlockingIssues).toBe(true);

    // Row 1 has extra_whitespace warning on name, email, ten_cong_ty
    expect(report.rows[0]?.isReady).toBe(true);
    expect(report.rows[0]?.whitespaceFields).toEqual(['name', 'email', 'ten_cong_ty']);

    // Row 2 duplicates Row 1 (case-insensitive)
    expect(report.rows[1]?.isDuplicateRepeat).toBe(true);
    expect(report.rows[1]?.duplicateOfRowIndex).toBe(1);
    expect(report.rows[1]?.errors[0]).toMatchObject({
      code: 'duplicate_email',
      autoFixable: true,
      duplicateOfRowIndex: 1,
    });

    // Row 3 has malformed email
    expect(report.rows[2]?.errors[0]).toMatchObject({
      code: 'invalid_email',
      detail: 'not-an-email',
    });

    // Row 4 misses name, email, and ten_cong_ty
    expect(report.rows[3]?.errors.map((e) => e.code)).toEqual([
      'missing_name',
      'missing_email',
      'missing_merge_var',
    ]);

    // Row 5 has tag_injection_stripped warning only
    expect(report.rows[4]?.isReady).toBe(true);
    expect(report.rows[4]?.warnings.map((w) => w.code)).toEqual(['tag_injection_stripped']);
  });

  it('detects missing required columns and handles link delivery mode without OTP', () => {
    const table: ParsedCsv = {
      header: ['Col A', 'Col B'],
      rows: [['Alice', '0901234567']],
    };
    const draftRows = buildMappedBulkDraftRows(table, [null, 'phone'], ['ten_cong_ty']);

    const emailModeReport = analyzeBulkPreflight({
      rows: draftRows,
      rawTable: table,
      columnMapping: [null, 'phone'],
      deliveryMode: 'email',
      requireEmailOtp: false,
      mergeVariables: ['ten_cong_ty'],
      requireMergeValues: true,
    });

    expect(emailModeReport.missingRequiredColumns).toEqual([
      { code: 'missing_name_column', field: 'name' },
      { code: 'missing_email_column', field: 'email' },
      { code: 'missing_merge_var_column', field: 'ten_cong_ty' },
    ]);
    expect(emailModeReport.hasBlockingIssues).toBe(true);

    // Link mode without email OTP allows empty emails and does not require an email column
    const linkTable: ParsedCsv = {
      header: ['Name', 'Phone'],
      rows: [
        ['Alice', '0901234567'],
        ['Bob', '0912345678'],
      ],
    };
    const linkMapping: (BulkTargetField | null)[] = ['name', 'phone'];
    const linkRows = buildMappedBulkDraftRows(linkTable, linkMapping, []);
    const linkReport = analyzeBulkPreflight({
      rows: linkRows,
      rawTable: linkTable,
      columnMapping: linkMapping,
      deliveryMode: 'link',
      requireEmailOtp: false,
      mergeVariables: [],
      requireMergeValues: false,
    });

    expect(linkReport.missingRequiredColumns).toEqual([]);
    expect(linkReport.errorRows).toBe(0);
    expect(linkReport.duplicateEmailRows).toBe(0);
    expect(linkReport.hasBlockingIssues).toBe(false);

    // Enabling email OTP in link mode requires email column & email values
    const otpReport = analyzeBulkPreflight({
      rows: linkRows,
      rawTable: linkTable,
      columnMapping: linkMapping,
      deliveryMode: 'link',
      requireEmailOtp: true,
      mergeVariables: [],
      requireMergeValues: false,
    });
    expect(otpReport.missingRequiredColumns).toEqual([{ code: 'missing_email_column', field: 'email' }]);
    expect(otpReport.missingEmailRows).toBe(2);
  });

  it('auto-trims whitespace and deduplicates ParsedCsv immutably, preserving numeric flags and empty emails', () => {
    const original: ParsedCsv = {
      header: ['Name', 'Email', 'Phone', 'Note', 'Company'],
      rows: [
        ['  Alice   Nguyen ', ' ALICE@example.com ', '901234567', '  keep unmapped  ', '  Acme Co  '],
        ['Alice Copy', 'alice@example.com', '912345678', 'drop me', 'Acme Co'],
        ['Bob Tran', '', '923456789', 'no email 1', 'Beta Co'],
        ['Carol Le', '', '934567890', 'no email 2', 'Gamma Co'],
        ['Alice Copy 2', '  Alice@Example.COM  ', '945678901', 'drop me 2', 'Acme Co'],
      ],
      numeric: [
        [false, false, true, false, false],
        [false, false, true, false, false],
        [false, false, true, false, false],
        [false, false, false, false, false],
        [false, false, true, false, false],
      ],
    };
    const mapping: (BulkTargetField | null)[] = ['name', 'email', 'phone', null, 'var:ten_cong_ty'];

    const cleaned = cleanBulkParsedTable(original, mapping);
    expect(cleaned.changed).toBe(true);
    expect(cleaned.removedDuplicateRows).toBe(2);
    expect(cleaned.trimmedRows).toBe(1);
    expect(cleaned.trimmedCells).toBe(3);
    expect(cleaned.keptRows).toBe(3);

    // Original input is untouched
    expect(original.rows).toHaveLength(5);
    expect(original.rows[0]?.[0]).toBe('  Alice   Nguyen ');

    // Kept rows are trimmed on mapped columns, unmapped column untouched, empty emails preserved
    expect(cleaned.table.rows).toEqual([
      ['Alice Nguyen', 'ALICE@example.com', '901234567', '  keep unmapped  ', 'Acme Co'],
      ['Bob Tran', '', '923456789', 'no email 1', 'Beta Co'],
      ['Carol Le', '', '934567890', 'no email 2', 'Gamma Co'],
    ]);
    // Numeric matrix stays aligned with kept rows
    expect(cleaned.table.numeric).toEqual([
      [false, false, true, false, false],
      [false, false, true, false, false],
      [false, false, false, false, false],
    ]);

    // Running cleanup a second time is strictly idempotent
    const secondPass = cleanBulkParsedTable(cleaned.table, mapping);
    expect(secondPass.changed).toBe(false);
    expect(secondPass.trimmedCells).toBe(0);
    expect(secondPass.removedDuplicateRows).toBe(0);

    // Re-analyzing after cleanup shows 0 whitespace and 0 duplicate issues
    const postRows = buildMappedBulkDraftRows(cleaned.table, mapping, ['ten_cong_ty']);
    const postReport = analyzeBulkPreflight({
      rows: postRows,
      rawTable: cleaned.table,
      columnMapping: mapping,
      deliveryMode: 'link',
      requireEmailOtp: false,
      mergeVariables: ['ten_cong_ty'],
      requireMergeValues: true,
    });
    expect(postReport.extraWhitespaceRows).toBe(0);
    expect(postReport.duplicateEmailRows).toBe(0);
    expect(postReport.canAutoClean).toBe(false);
    expect(postReport.hasBlockingIssues).toBe(false);
  });

  it('auto-cleans CRM / draft rows and reports removed CRM party IDs', () => {
    const crmRows: BulkDraftRowInput[] = [
      {
        rowIndex: 1,
        name: '  Nguyen Van An ',
        email: 'an@example.com',
        phone: '0901234567',
        crmPartyId: 'crm-1',
        mergeValues: { ten_cong_ty: '  Cong ty A  ' },
        rawCells: {},
      },
      {
        rowIndex: 2,
        name: 'Nguyen Van An (Dup)',
        email: ' AN@EXAMPLE.COM ',
        phone: '0901234567',
        crmPartyId: 'crm-2',
        mergeValues: { ten_cong_ty: 'Cong ty A' },
        rawCells: {},
      },
      {
        rowIndex: 3,
        name: 'Tran Binh',
        email: 'binh@example.com',
        phone: '0912345678',
        crmPartyId: 'crm-3',
        mergeValues: { ten_cong_ty: 'Cong ty B' },
        rawCells: {},
      },
    ];

    const cleaned = cleanBulkDraftRows(crmRows);
    expect(cleaned.changed).toBe(true);
    expect(cleaned.removedDuplicateRows).toBe(1);
    expect(cleaned.removedCrmPartyIds).toEqual(['crm-2']);
    expect(cleaned.trimmedRows).toBe(1);
    expect(cleaned.trimmedFields).toBe(2);
    expect(cleaned.rows.map((r) => [r.rowIndex, r.name, r.crmPartyId, r.mergeValues.ten_cong_ty])).toEqual([
      [1, 'Nguyen Van An', 'crm-1', 'Cong ty A'],
      [2, 'Tran Binh', 'crm-3', 'Cong ty B'],
    ]);
  });

  it('handles full 200-recipient SME batch deterministically', () => {
    const rows: string[][] = Array.from({ length: 200 }, (_, i) => [
      `  User ${i + 1} `,
      i % 50 === 0 ? 'dup@example.com' : `user${i + 1}@example.com`,
      `0901000${String(i).padStart(3, '0')}`,
    ]);
    const table: ParsedCsv = { header: ['Name', 'Email', 'Phone'], rows };
    const mapping: (BulkTargetField | null)[] = ['name', 'email', 'phone'];
    const draftRows = buildMappedBulkDraftRows(table, mapping, []);

    const before = analyzeBulkPreflight({
      rows: draftRows,
      rawTable: table,
      columnMapping: mapping,
      deliveryMode: 'email',
      requireEmailOtp: false,
      mergeVariables: [],
      requireMergeValues: false,
    });
    expect(before.totalRows).toBe(200);
    expect(before.duplicateEmailRows).toBe(3); // indices 50, 100, 150 duplicate index 0
    expect(before.extraWhitespaceRows).toBe(200);

    const cleaned = cleanBulkParsedTable(table, mapping);
    expect(cleaned.removedDuplicateRows).toBe(3);
    expect(cleaned.keptRows).toBe(197);
    expect(cleaned.trimmedRows).toBe(197);
  });

  it('never deduplicates or deletes malformed placeholder email strings like N/A or -', () => {
    const table: ParsedCsv = {
      header: ['Name', 'Email'],
      rows: [
        ['Alice', 'N/A'],
        ['Bob', 'n/a'],
        ['Carol', '-'],
        ['Dave', '-'],
        ['Eve', 'eve@example.com'],
        ['Eve Dup', 'EVE@example.com'],
      ],
    };
    const mapping: (BulkTargetField | null)[] = ['name', 'email'];
    const draftRows = buildMappedBulkDraftRows(table, mapping, []);

    const report = analyzeBulkPreflight({
      rows: draftRows,
      rawTable: table,
      columnMapping: mapping,
      deliveryMode: 'email',
      requireEmailOtp: false,
      mergeVariables: [],
      requireMergeValues: false,
    });
    expect(report.invalidEmailRows).toBe(4);
    expect(report.duplicateEmailRows).toBe(1); // Only Eve Dup duplicates valid eve@example.com

    const cleaned = cleanBulkParsedTable(table, mapping);
    expect(cleaned.removedDuplicateRows).toBe(1);
    expect(cleaned.keptRows).toBe(5); // All 4 placeholder rows are preserved for manual fixing
    expect(cleaned.table.rows.map((r) => r[0])).toEqual(['Alice', 'Bob', 'Carol', 'Dave', 'Eve']);

    const cleanedDrafts = cleanBulkDraftRows(draftRows);
    expect(cleanedDrafts.removedDuplicateRows).toBe(1);
    expect(cleanedDrafts.keptRows).toBe(5);
  });

  it('prefers keeping the first valid row over an earlier broken duplicate row', () => {
    const table: ParsedCsv = {
      header: ['Name', 'Email'],
      rows: [
        ['', 'alice@example.com'],
        ['Alice Nguyen', 'ALICE@example.com'],
        ['Alice Third', 'alice@example.com'],
      ],
    };
    const mapping: (BulkTargetField | null)[] = ['name', 'email'];
    const draftRows = buildMappedBulkDraftRows(table, mapping, []);

    const report = analyzeBulkPreflight({
      rows: draftRows,
      rawTable: table,
      columnMapping: mapping,
      deliveryMode: 'email',
      requireEmailOtp: false,
      mergeVariables: [],
      requireMergeValues: false,
    });
    expect(report.rows[0]?.isDuplicateRepeat).toBe(true);
    expect(report.rows[0]?.duplicateOfRowIndex).toBe(2);
    expect(report.rows[1]?.isDuplicateRepeat).toBe(false);
    expect(report.rows[2]?.isDuplicateRepeat).toBe(true);
    expect(report.rows[2]?.duplicateOfRowIndex).toBe(2);

    const cleaned = cleanBulkParsedTable(table, mapping);
    expect(cleaned.removedDuplicateRows).toBe(2);
    expect(cleaned.table.rows).toEqual([['Alice Nguyen', 'ALICE@example.com']]);
  });
});

describe('RFC 4180 formula-injection-safe error CSV export (#12412)', () => {
  it('neutralizes leading =, +, -, @, tab, CR, and leading-space formula triggers', () => {
    expect(escapePreflightCsvCell('=SUM(A1:A2)')).toBe('"\'=SUM(A1:A2)"');
    expect(escapePreflightCsvCell('+cmd|\' /C calc\'!A0')).toBe('"\'+cmd|\' /C calc\'!A0"');
    expect(escapePreflightCsvCell('-2+3')).toBe('"\'-2+3"');
    expect(escapePreflightCsvCell('@SUM(1,2)')).toBe('"\'@SUM(1,2)"');
    expect(escapePreflightCsvCell('\t=1+1')).toBe('"\'\t=1+1"');
    expect(escapePreflightCsvCell('\r=1+1')).toBe('"\'\r=1+1"');
    expect(escapePreflightCsvCell(' \t=1+1')).toBe('"\' \t=1+1"');
    expect(escapePreflightCsvCell('\u00A0=1+1')).toBe('"\'\u00A0=1+1"');
    expect(escapePreflightCsvCell(' =HYPERLINK("http://evil")')).toBe('"\' =HYPERLINK(""http://evil"")"');
    expect(escapePreflightCsvCell(' -500000')).toBe('"\' -500000"');
    // Plain signed phones and amounts stay unprefixed so exported CSVs round-trip cleanly on re-upload
    expect(escapePreflightCsvCell('+84901234567')).toBe('"+84901234567"');
    expect(escapePreflightCsvCell('+84 901 234 567')).toBe('"+84 901 234 567"');
    expect(escapePreflightCsvCell('-500000')).toBe('"-500000"');
    expect(escapePreflightCsvCell('-12.50')).toBe('"-12.50"');
    expect(escapePreflightCsvCell('  Plain leading spaces')).toBe('"  Plain leading spaces"');
    expect(escapePreflightCsvCell('Normal "quoted", value')).toBe('"Normal ""quoted"", value"');
    expect(escapePreflightCsvCell('')).toBe('""');
  });

  it('exports only error rows with BOM, CRLF, and neutralized headers and cells', () => {
    const table: ParsedCsv = {
      header: ['=Header', 'Email', 'Company'],
      rows: [
        ['Valid Person', 'valid@example.com', 'Safe Co'],
        ['=CMD|calc', 'bad-email', '+1+2'],
        ['@Evil, "Inc"', 'valid@example.com', '-SUM(A1:A2)'],
      ],
    };
    const mapping: (BulkTargetField | null)[] = ['name', 'email', 'var:ten_cong_ty'];
    const draftRows = buildMappedBulkDraftRows(table, mapping, ['ten_cong_ty']);
    const report = analyzeBulkPreflight({
      rows: draftRows,
      rawTable: table,
      columnMapping: mapping,
      deliveryMode: 'email',
      requireEmailOtp: false,
      mergeVariables: ['ten_cong_ty'],
      requireMergeValues: true,
    });

    const csv = buildPreflightErrorRowsCsv({
      report,
      locale: 'en',
      formatIssue: (issue) => issue.code,
      rawTable: table,
    });

    expect(csv.startsWith('\uFEFF')).toBe(true);
    const lines = csv.slice(1).split('\r\n').filter(Boolean);
    expect(lines).toHaveLength(3); // 1 header + 2 error rows (row 1 is valid and excluded)
    expect(lines[0]).toBe('"Row","Issues to fix","\'=Header","Email","Company"');
    expect(lines[1]).toBe('"2","invalid_email","\'=CMD|calc","bad-email","\'+1+2"');
    expect(lines[2]).toBe('"3","duplicate_email","\'@Evil, ""Inc""","valid@example.com","\'-SUM(A1:A2)"');
  });

  it('exports error rows cleanly when no rawTable is provided (CRM / direct draft mode)', () => {
    const rows: BulkDraftRowInput[] = [
      {
        rowIndex: 1,
        name: 'Alice',
        email: 'alice@example.com',
        phone: '0901234567',
        crmPartyId: 'c1',
        mergeValues: { ten_cong_ty: 'Acme' },
        rawCells: {},
      },
      {
        rowIndex: 2,
        name: '=IMPORTXML("http://evil")',
        email: '',
        phone: '+84901234567',
        crmPartyId: 'c2',
        mergeValues: { ten_cong_ty: '' },
        rawCells: {},
      },
    ];
    const report = analyzeBulkPreflight({
      rows,
      deliveryMode: 'email',
      requireEmailOtp: false,
      mergeVariables: ['ten_cong_ty'],
      requireMergeValues: true,
    });

    const csv = buildPreflightErrorRowsCsv({
      report,
      locale: 'vi',
      formatIssue: (issue) => issue.code,
      mergeVariables: ['ten_cong_ty'],
    });
    const lines = csv.slice(1).split('\r\n').filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('"Dòng","Lỗi cần sửa","Họ và tên","Email","Số điện thoại","ten_cong_ty"');
    expect(lines[1]).toBe('"2","missing_email; missing_merge_var","\'=IMPORTXML(""http://evil"")","","+84901234567",""');
  });

  it('preserves restored XLSX leading-zero phone numbers and round-trips signed phones/amounts cleanly on re-upload', async () => {
    const xlsxTable: ParsedCsv = {
      header: ['Name', 'Email', 'Phone', 'Amount'],
      rows: [
        ['Alice', 'bad-email', '901234567', '-500000'],
        ['Bob', 'bad-email-2', '+84 901 234 567', '+120000'],
      ],
      numeric: [
        [false, false, true, false],
        [false, false, false, false],
      ],
    };
    const mapping: (BulkTargetField | null)[] = ['name', 'email', 'phone', 'var:so_tien'];
    const draftRows = buildMappedBulkDraftRows(xlsxTable, mapping, ['so_tien']);
    expect(draftRows[0]?.phone).toBe('0901234567');

    const report = analyzeBulkPreflight({
      rows: draftRows,
      rawTable: xlsxTable,
      columnMapping: mapping,
      deliveryMode: 'email',
      requireEmailOtp: false,
      mergeVariables: ['so_tien'],
      requireMergeValues: true,
    });

    const csv = buildPreflightErrorRowsCsv({
      report,
      locale: 'en',
      formatIssue: (issue) => issue.code,
      rawTable: xlsxTable,
      columnMapping: mapping,
    });

    // Re-parse the exported CSV as a user would after fixing the emails
    const reparsed = await parseBulkSpreadsheetFile(new File([csv], 'errors.csv', { type: 'text/csv' }));
    expect(reparsed.header).toEqual(['Row', 'Issues to fix', 'Name', 'Email', 'Phone', 'Amount']);
    expect(reparsed.rows[0]?.[4]).toBe('0901234567');
    expect(reparsed.rows[0]?.[5]).toBe('-500000');
    expect(reparsed.rows[1]?.[4]).toBe('+84 901 234 567');
    expect(reparsed.rows[1]?.[5]).toBe('+120000');
  });

  it('preserves full untruncated merge values in CRM error CSV and caps 60-col exports within import header limit', async () => {
    const longVal = 'A'.repeat(550);
    const crmRows: BulkDraftRowInput[] = [
      {
        rowIndex: 1,
        name: 'Alice',
        email: 'alice@example.com',
        phone: '0901234567',
        crmPartyId: 'c1',
        mergeValues: { note: longVal },
        rawCells: {},
      },
    ];
    const crmReport = analyzeBulkPreflight({
      rows: crmRows,
      deliveryMode: 'email',
      requireEmailOtp: false,
      mergeVariables: ['note'],
      requireMergeValues: true,
    });
    expect(crmReport.rows[0]?.errors[0]?.code).toBe('merge_var_too_long');
    const crmCsv = buildPreflightErrorRowsCsv({
      report: crmReport,
      locale: 'en',
      formatIssue: (issue) => issue.code,
      mergeVariables: ['note'],
    });
    const reparsedCrm = await parseBulkSpreadsheetFile(new File([crmCsv], 'crm-errors.csv', { type: 'text/csv' }));
    expect(reparsedCrm.rows[0]?.[5]).toBe(longVal);

    // 60-column source CSV exports <= 60 columns (preserving mapped columns) so re-upload succeeds
    const wideHeaders = Array.from({ length: 60 }, (_, i) => (i === 0 ? 'Name' : i === 59 ? 'Email' : `Extra_${i}`));
    const wideRow = Array.from({ length: 60 }, (_, i) => (i === 0 ? 'Bob' : i === 59 ? 'not-an-email' : `v${i}`));
    const wideTable: ParsedCsv = { header: wideHeaders, rows: [wideRow] };
    const wideMapping: (BulkTargetField | null)[] = wideHeaders.map((_, i) =>
      i === 0 ? 'name' : i === 59 ? 'email' : null,
    );
    const wideReport = analyzeBulkPreflight({
      rows: buildMappedBulkDraftRows(wideTable, wideMapping, []),
      rawTable: wideTable,
      columnMapping: wideMapping,
      deliveryMode: 'email',
      requireEmailOtp: false,
      mergeVariables: [],
      requireMergeValues: false,
    });
    const wideCsv = buildPreflightErrorRowsCsv({
      report: wideReport,
      locale: 'en',
      formatIssue: (issue) => issue.code,
      rawTable: wideTable,
      columnMapping: wideMapping,
    });
    const reparsedWide = await parseBulkSpreadsheetFile(new File([wideCsv], 'wide-errors.csv', { type: 'text/csv' }));
    expect(reparsedWide.header).toHaveLength(60);
    expect(reparsedWide.header).toContain('Name');
    expect(reparsedWide.header).toContain('Email');
  });
});

describe('SignBulkPreflightPanel SSR, accessibility & bilingual parity (#12412)', () => {
  it('renders accessible pre-flight issues table, 1-click actions, and AI-off badge in VI and EN', () => {
    const table: ParsedCsv = {
      header: ['Họ tên', 'Email'],
      rows: [
        ['  Nguyễn Văn An ', 'an@example.com'],
        ['Trần Bình', 'AN@example.com'],
        ['Lê Cường', 'invalid-email'],
      ],
    };
    const mapping: (BulkTargetField | null)[] = ['name', 'email'];
    const report = analyzeBulkPreflight({
      rows: buildMappedBulkDraftRows(table, mapping, []),
      rawTable: table,
      columnMapping: mapping,
      deliveryMode: 'email',
      requireEmailOtp: false,
      mergeVariables: [],
      requireMergeValues: false,
    });

    const viHtml = renderToStaticMarkup(
      createElement(IntlProvider, {
        locale: 'vi',
        messages: catalog('vi'),
        children: createElement(SignBulkPreflightPanel, {
          report,
          onAutoClean: () => {},
          onDownloadErrorCsv: () => {},
        }),
      }),
    );

    expect(viHtml).toContain('data-testid="sign-bulk-preflight-panel"');
    expect(viHtml).toContain('data-testid="sign-bulk-preflight-ai-off-badge"');
    expect(viHtml).toContain('data-testid="sign-bulk-preflight-clean-btn"');
    expect(viHtml).toContain('data-testid="sign-bulk-preflight-download-errors-btn"');
    expect(viHtml).toContain('data-testid="sign-bulk-preflight-issues-table"');
    expect(viHtml).toContain('Tự làm sạch khoảng trắng &amp; bỏ dòng trùng');
    expect(viHtml).toContain('Tải dòng lỗi (CSV) (2)');
    expect(viHtml).toContain('role="status"');
    expect(viHtml).toContain('aria-live="polite"');
    expect(viHtml).toContain('scope="col"');
    expect(viHtml).toContain('min-h-11');

    const enHtml = renderToStaticMarkup(
      createElement(IntlProvider, {
        locale: 'en',
        messages: catalog('en'),
        children: createElement(SignBulkPreflightPanel, {
          report,
          onAutoClean: () => {},
          onDownloadErrorCsv: () => {},
        }),
      }),
    );
    expect(enHtml).toContain('Auto-trim &amp; deduplicate');
    expect(enHtml).toContain('Download error rows (CSV) (2)');
    expect(enHtml).toContain('Deterministic, AI-off ready');
  });

  it('renders clean ready banner when all rows pass pre-flight', () => {
    const table: ParsedCsv = {
      header: ['Name', 'Email'],
      rows: [['Alice', 'alice@example.com']],
    };
    const mapping: (BulkTargetField | null)[] = ['name', 'email'];
    const report = analyzeBulkPreflight({
      rows: buildMappedBulkDraftRows(table, mapping, []),
      rawTable: table,
      columnMapping: mapping,
      deliveryMode: 'email',
      requireEmailOtp: false,
      mergeVariables: [],
      requireMergeValues: false,
    });

    const html = renderToStaticMarkup(
      createElement(IntlProvider, {
        locale: 'vi',
        messages: catalog('vi'),
        children: createElement(SignBulkPreflightPanel, {
          report,
          onAutoClean: () => {},
          onDownloadErrorCsv: () => {},
        }),
      }),
    );
    expect(html).toContain('data-testid="sign-bulk-preflight-ready-banner"');
    expect(html).not.toContain('data-testid="sign-bulk-preflight-download-errors-btn"');
    expect(html).not.toContain('data-testid="sign-bulk-preflight-issues-table"');
  });

  it('keeps 100% VI/EN i18n key parity and zero em/en dashes for sign.bulk.preflight', () => {
    const viPreflight = viCatalog.sign.bulk.preflight as unknown as Record<string, unknown>;
    const enPreflight = en.sign.bulk.preflight as unknown as Record<string, unknown>;

    expect(collectLeafKeys(enPreflight)).toEqual(collectLeafKeys(viPreflight));
    for (const val of [...collectLeafValues(viPreflight), ...collectLeafValues(enPreflight)]) {
      expect(val.trim().length).toBeGreaterThan(0);
      expect(val).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
