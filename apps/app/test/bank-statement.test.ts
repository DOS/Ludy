// Bank statements (issue #326): finding a bank export's columns by their headers, the lines under them, and CSV as
// banks write it.
import { describe, expect, it } from 'vitest';
import { findColumns, headerKey, headerLabels, lastFullMonth, parseCsv, readStatementFile, readStatementRows, statementRows } from '../src/lib/bank-statement.ts';
import { sheetToTable } from '../src/lib/contact-csv.ts';
import { readFirstSheet, zipStored, type SheetCell, type SheetRows } from '../src/lib/xlsx.ts';

const sheet = (rows: Record<number, Array<string | number | null>>): SheetRows =>
  new Map(
    Object.entries(rows).map(([n, cells]) => [
      Number(n),
      new Map(
        cells.flatMap((v, col): Array<[number, SheetCell]> =>
          v === null ? [] : [[col, typeof v === 'number' ? { kind: 'number', value: String(v) } : { kind: 'text', value: v }]],
        ),
      ),
    ]),
  );

describe('headerKey', () => {
  it('drops marks and case', () => {
    expect(headerKey(' Số tiền ghi Nợ (VND) ')).toBe('so tien ghi no vnd');
    expect(headerKey('Ngày GD')).toBe('ngay gd');
  });
});

describe('findColumns', () => {
  it('finds the header under the title rows, with money in and out columns', () => {
    const rows = sheet({
      1: ['SAO KÊ TÀI KHOẢN'],
      2: ['Số tài khoản: 0011 0000 0000'],
      4: ['STT', 'Ngày giao dịch', 'Số tham chiếu', 'Số tiền ghi nợ', 'Số tiền ghi có', 'Số dư', 'Nội dung'],
      5: [1, '01/09/2026', 'FT001', null, '50.000.000', '50.000.000', 'Góp vốn'],
      6: [2, 46268, 'FT002', 11000, null, 49989000, 'Phí SMS'],
      7: [null, 'Tổng cộng', null, 11000, '50.000.000'],
    });
    const mapping = findColumns(rows);
    expect(mapping).toEqual({ headerRow: 4, columns: { date: 1, reference: 2, moneyOut: 3, moneyIn: 4, balance: 5, description: 6, amount: null, counterpartyAccount: null } });
    expect(headerLabels(rows, 4).map((h) => h.label)).toEqual(['STT', 'Ngày giao dịch', 'Số tham chiếu', 'Số tiền ghi nợ', 'Số tiền ghi có', 'Số dư', 'Nội dung']);
    // Number cells go as stored, text amounts made plain; the total row has no date and is left out.
    expect(statementRows(rows, mapping as NonNullable<typeof mapping>)).toEqual([
      { rowNo: 5, date: '01/09/2026', description: 'Góp vốn', moneyIn: '50000000', moneyOut: '', balance: '50000000', reference: 'FT001' },
      { rowNo: 6, date: '46268', description: 'Phí SMS', moneyIn: '', moneyOut: '11000', balance: '49989000', reference: 'FT002' },
    ]);
    expect(readStatementRows(rows, mapping as NonNullable<typeof mapping>)).toMatchObject({
      skipped: [],
      skippedCount: 0,
    });
  });

  it('surfaces dateless rows holding an amount while ignoring totals rows in date or description (#2188)', () => {
    const rows = sheet({
      1: ['Ngày giao dịch', 'Diễn giải', 'Ghi nợ', 'Ghi có', 'Số dư'],
      2: ['01/09/2026', 'Thu tiền hàng', null, '2.000.000', '12.000.000'],
      3: [null, 'Thanh toán công ty ABC', '500.000', null, null],
      4: ['', 'Thu cùng ngày', null, 300000, null],
      5: [null, 'Tổng cộng', '500.000', '2.300.000', null],
    });
    const mapping = findColumns(rows) as NonNullable<ReturnType<typeof findColumns>>;
    const parsed = readStatementRows(rows, mapping);
    expect(parsed?.rows.map((r) => r.rowNo)).toEqual([2]);
    expect(parsed?.skipped).toEqual([
      { rowNo: 3, amount: '-500000' },
      { rowNo: 4, amount: '300000' },
    ]);
    expect(parsed?.skippedCount).toBe(2);
  });

  it('takes one signed amount column when the file has no sides, and English headers', () => {
    const rows = sheet({ 1: ['Transaction Date', 'Description', 'Amount', 'Balance', 'Reference'], 2: ['2026-09-01', 'Fee', '-11,000', '989,000', 'R1'] });
    const mapping = findColumns(rows);
    expect(mapping?.columns).toEqual({ date: 0, description: 1, amount: 2, balance: 3, reference: 4, moneyIn: null, moneyOut: null, counterpartyAccount: null });
    expect(statementRows(rows, mapping as NonNullable<typeof mapping>)).toEqual([
      { rowNo: 2, date: '2026-09-01', description: 'Fee', moneyIn: '-11000', moneyOut: '', balance: '989000', reference: 'R1' },
    ]);
  });

  it('refuses an exponent typed as text, and keeps one in a number cell', () => {
    const rows = sheet({ 1: ['Ngày', 'Ghi có', 'Ghi nợ'], 2: ['01/09/2026', '1e3', null], 3: ['02/09/2026', null, 1.5e16] });
    const mapping = findColumns(rows);
    expect(statementRows(rows, mapping as NonNullable<typeof mapping>)?.map((r) => [r.moneyIn, r.moneyOut])).toEqual([
      ['?', ''],
      ['', '15000000000000000'],
    ]);
  });

  it('finds nothing without a date and an amount', () => {
    expect(findColumns(sheet({ 1: ['Tên', 'Địa chỉ'], 2: ['Ngày', 'Ghi chú'] }))).toBeNull();
  });
});

describe('parseCsv', () => {
  it('reads semicolons, quotes and a byte order mark', () => {
    const rows = parseCsv('﻿Ngày;Nội dung;Ghi có\r\n01/09/2026;"Thu tiền; khách ""A""";1.000.000\r\n\r\n02/09/2026;Phí;\n');
    expect([...rows.keys()]).toEqual([1, 2, 4]);
    expect(rows.get(2)?.get(1)).toEqual({ kind: 'text', value: 'Thu tiền; khách "A"' });
    expect(rows.get(4)?.has(2)).toBe(false);
  });

  it('reads commas and tabs', () => {
    expect(parseCsv('a,b,c\n1,"2,5",3').get(2)?.get(1)?.value).toBe('2,5');
    expect(parseCsv('a\tb\n1\t2').get(2)?.get(1)?.value).toBe('2');
  });
});

describe('lastFullMonth (#3602)', () => {
  it('is the month before today in Vietnam, across a year end', () => {
    expect(lastFullMonth(new Date('2026-11-17T03:00:00Z'))).toBe('2026-10');
    expect(lastFullMonth(new Date('2027-01-05T03:00:00Z'))).toBe('2026-12');
  });
  it('follows the Vietnam calendar day, not UTC', () => {
    // 2026-11-30 18:00 UTC is already 1 December in Vietnam.
    expect(lastFullMonth(new Date('2026-11-30T18:00:00Z'))).toBe('2026-11');
  });
});

function buildStyledXlsx(opts: {
  stylesXml?: string;
  sheetRowsXml: string;
  sharedStrings?: string[];
}): Uint8Array {
  const enc = (s: string) => new TextEncoder().encode(s);
  const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const relNs = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const files: Array<{ name: string; data: Uint8Array }> = [
    { name: '[Content_Types].xml', data: enc('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>') },
    {
      name: 'xl/workbook.xml',
      data: enc(`<workbook xmlns="${ns}" xmlns:r="${relNs}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: enc(
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
          '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>' +
          '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
          '</Relationships>',
      ),
    },
    {
      name: 'xl/sharedStrings.xml',
      data: enc(`<sst xmlns="${ns}">${(opts.sharedStrings ?? []).map((s) => `<si><t>${s}</t></si>`).join('')}</sst>`),
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: enc(`<worksheet xmlns="${ns}"><sheetData>${opts.sheetRowsXml}</sheetData></worksheet>`),
    },
  ];
  if (opts.stylesXml !== undefined) files.push({ name: 'xl/styles.xml', data: enc(opts.stylesXml) });
  return zipStored(files);
}

const STYLES_WITH_ALL_ZEROS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<x:styleSheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <x:numFmts count="9">
    <x:numFmt numFmtId="164" formatCode="00000"/>
    <x:numFmt numFmtId="165" formatCode="000000"/>
    <x:numFmt numFmtId="166" formatCode="0000000000"/>
    <x:numFmt numFmtId="167" formatCode="${'0'.repeat(30)}"/>
    <x:numFmt numFmtId="168" formatCode="${'0'.repeat(31)}"/>
    <x:numFmt numFmtId="169" formatCode="#,##0"/>
    <x:numFmt numFmtId="170" formatCode="0.00"/>
    <x:numFmt numFmtId="171" formatCode="@"/>
    <x:numFmt numFmtId="172" formatCode="&quot;0000000000&quot;"/>
  </x:numFmts>
  <x:cellStyleXfs count="2">
    <x:xf numFmtId="0"/>
    <x:xf numFmtId="166"/>
  </x:cellStyleXfs>
  <x:cellXfs count="10">
    <x:xf numFmtId="0"/>
    <x:xf numFmtId="164" applyNumberFormat="1"/>
    <x:xf numFmtId="165" applyNumberFormat="1"><x:alignment horizontal="left"/></x:xf>
    <x:xf numFmtId="166" applyNumberFormat="1"/>
    <x:xf numFmtId="167" applyNumberFormat="1"/>
    <x:xf numFmtId="168" applyNumberFormat="1"/>
    <x:xf numFmtId="169" applyNumberFormat="1"/>
    <x:xf numFmtId="170" applyNumberFormat="1"/>
    <x:xf numFmtId="171" applyNumberFormat="1"/>
    <x:xf numFmtId="172" applyNumberFormat="1"/>
  </x:cellXfs>
</x:styleSheet>`;

describe('browser xlsx all-zero format handling (#6384)', () => {
  it('marks numeric cells with 6-to-30 all-zero custom formats only, ignoring boundary widths and other formats', async () => {
    const bytes = buildStyledXlsx({
      stylesXml: STYLES_WITH_ALL_ZEROS,
      sharedStrings: ['0123456789'],
      sheetRowsXml:
        '<row r="1">' +
        '<c r="A1" s="1"><v>1234</v></c>' + // 5 zeros -> ignored
        '<c r="B1" s="2"><v>1234</v></c>' + // 6 zeros (with <alignment/> child) -> pad 6
        '<c r="C1" s="3"><v>123456789</v></c>' + // 10 zeros -> pad 10
        '<c r="D1" s="4"><v>99</v></c>' + // 30 zeros -> pad 30
        '<c r="E1" s="5"><v>99</v></c>' + // 31 zeros -> ignored
        '<c r="F1" s="6"><v>1500000</v></c>' + // #,##0 -> ignored
        '<c r="G1" s="7"><v>12.5</v></c>' + // 0.00 -> ignored
        '<c r="H1" s="8"><v>12345</v></c>' + // @ -> ignored
        '<c r="I1" s="9"><v>123</v></c>' + // "0000000000" quoted -> ignored
        '<c r="J1" s="3" t="s"><v>0</v></c>' + // shared string with s=3 -> no pad
        '<c r="K1" s="3" t="inlineStr"><is><t>0123</t></is></c>' + // inlineStr with s=3 -> no pad
        '</row>',
    });
    const sheet = await readFirstSheet(bytes);
    const row = sheet.get(1);
    expect(row?.get(0)).toEqual({ kind: 'number', value: '1234' });
    expect(row?.get(1)).toEqual({ kind: 'number', value: '1234', pad: 6 });
    expect(row?.get(2)).toEqual({ kind: 'number', value: '123456789', pad: 10 });
    expect(row?.get(3)).toEqual({ kind: 'number', value: '99', pad: 30 });
    expect(row?.get(4)).toEqual({ kind: 'number', value: '99' });
    expect(row?.get(5)).toEqual({ kind: 'number', value: '1500000' });
    expect(row?.get(6)).toEqual({ kind: 'number', value: '12.5' });
    expect(row?.get(7)).toEqual({ kind: 'number', value: '12345' });
    expect(row?.get(8)).toEqual({ kind: 'number', value: '123' });
    expect(row?.get(9)).toEqual({ kind: 'text', value: '0123456789' });
    expect(row?.get(10)).toEqual({ kind: 'text', value: '0123' });
  });

  it('preserves leading zeros only on the counterparty account column in bank statement imports', async () => {
    const bytes = buildStyledXlsx({
      stylesXml: STYLES_WITH_ALL_ZEROS,
      sharedStrings: ['0123456789'],
      sheetRowsXml:
        '<row r="1">' +
        '<c r="A1" t="inlineStr"><is><t>Ngày giao dịch</t></is></c>' +
        '<c r="B1" t="inlineStr"><is><t>Nội dung</t></is></c>' +
        '<c r="C1" t="inlineStr"><is><t>Ghi có</t></is></c>' +
        '<c r="D1" t="inlineStr"><is><t>Số dư</t></is></c>' +
        '<c r="E1" t="inlineStr"><is><t>Số tham chiếu</t></is></c>' +
        '<c r="F1" t="inlineStr"><is><t>Số tài khoản đối tác</t></is></c>' +
        '</row>' +
        '<row r="2">' +
        '<c r="A2" t="inlineStr"><is><t>01/09/2026</t></is></c>' +
        '<c r="B2" t="inlineStr"><is><t>Thu tiền hàng</t></is></c>' +
        '<c r="C2" s="3"><v>2000000</v></c>' + // amount formatted with 0000000000 must stay 2000000
        '<c r="D2" s="3"><v>5000000</v></c>' + // balance formatted with 0000000000 must stay 5000000
        '<c r="E2" s="3"><v>456</v></c>' + // reference formatted with 0000000000 must stay 456
        '<c r="F2" s="3"><v>123456789</v></c>' + // 10 zeros -> 0123456789
        '</row>' +
        '<row r="3">' +
        '<c r="A3" s="3"><v>46268</v></c>' + // numeric date formatted with 0000000000 must stay 46268
        '<c r="B3" t="inlineStr"><is><t>Chuyển khoản</t></is></c>' +
        '<c r="C3"><v>100000</v></c>' +
        '<c r="D3"><v>5100000</v></c>' +
        '<c r="E3"><v>457</v></c>' +
        '<c r="F3" s="2"><v>42</v></c>' + // 6 zeros -> 000042
        '</row>' +
        '<row r="4">' +
        '<c r="A4" t="inlineStr"><is><t>03/09/2026</t></is></c>' +
        '<c r="B4" t="inlineStr"><is><t>30 zeros</t></is></c>' +
        '<c r="C4"><v>100000</v></c>' +
        '<c r="D4"><v>5200000</v></c>' +
        '<c r="E4"><v>458</v></c>' +
        '<c r="F4" s="4"><v>123</v></c>' + // 30 zeros -> 27 leading zeros + 123
        '</row>' +
        '<row r="5">' +
        '<c r="A5" t="inlineStr"><is><t>04/09/2026</t></is></c>' +
        '<c r="B5" t="inlineStr"><is><t>Ignored widths and formats</t></is></c>' +
        '<c r="C5"><v>100000</v></c>' +
        '<c r="D5"><v>5300000</v></c>' +
        '<c r="E5"><v>459</v></c>' +
        '<c r="F5" s="1"><v>1234</v></c>' + // 5 zeros -> ignored
        '</row>' +
        '<row r="6">' +
        '<c r="A6" t="inlineStr"><is><t>05/09/2026</t></is></c>' +
        '<c r="B6" t="inlineStr"><is><t>31 zeros ignored</t></is></c>' +
        '<c r="C6"><v>100000</v></c>' +
        '<c r="D6"><v>5400000</v></c>' +
        '<c r="E6"><v>460</v></c>' +
        '<c r="F6" s="5"><v>1234</v></c>' + // 31 zeros -> ignored
        '</row>' +
        '<row r="7">' +
        '<c r="A7" t="inlineStr"><is><t>06/09/2026</t></is></c>' +
        '<c r="B7" t="inlineStr"><is><t>Non-all-zero format</t></is></c>' +
        '<c r="C7"><v>100000</v></c>' +
        '<c r="D7"><v>5500000</v></c>' +
        '<c r="E7"><v>461</v></c>' +
        '<c r="F7" s="6"><v>12345</v></c>' + // #,##0 -> ignored
        '</row>' +
        '<row r="8">' +
        '<c r="A8" t="inlineStr"><is><t>07/09/2026</t></is></c>' +
        '<c r="B8" t="inlineStr"><is><t>Negative and decimal untouched</t></is></c>' +
        '<c r="C8"><v>100000</v></c>' +
        '<c r="D8"><v>5600000</v></c>' +
        '<c r="E8"><v>462</v></c>' +
        '<c r="F8" s="3"><v>-12345</v></c>' + // negative -> not zero-padded
        '</row>' +
        '<row r="9">' +
        '<c r="A9" t="inlineStr"><is><t>08/09/2026</t></is></c>' +
        '<c r="B9" t="inlineStr"><is><t>Decimal untouched</t></is></c>' +
        '<c r="C9"><v>100000</v></c>' +
        '<c r="D9"><v>5700000</v></c>' +
        '<c r="E9"><v>463</v></c>' +
        '<c r="F9" s="3"><v>123.45</v></c>' + // decimal -> not zero-padded
        '</row>' +
        '<row r="10">' +
        '<c r="A10" t="inlineStr"><is><t>09/09/2026</t></is></c>' +
        '<c r="B10" t="inlineStr"><is><t>Already wider</t></is></c>' +
        '<c r="C10"><v>100000</v></c>' +
        '<c r="D10"><v>5800000</v></c>' +
        '<c r="E10"><v>464</v></c>' +
        '<c r="F10" s="3"><v>12345678901</v></c>' + // >= 10 digits -> unchanged
        '</row>' +
        '<row r="11">' +
        '<c r="A11" t="inlineStr"><is><t>10/09/2026</t></is></c>' +
        '<c r="B11" t="inlineStr"><is><t>Shared string account</t></is></c>' +
        '<c r="C11"><v>100000</v></c>' +
        '<c r="D11"><v>5900000</v></c>' +
        '<c r="E11"><v>465</v></c>' +
        '<c r="F11" s="3" t="s"><v>0</v></c>' +
        '</row>' +
        '<row r="12">' +
        '<c r="A12" t="inlineStr"><is><t>11/09/2026</t></is></c>' +
        '<c r="B12" t="inlineStr"><is><t>Scientific untouched</t></is></c>' +
        '<c r="C12"><v>100000</v></c>' +
        '<c r="D12"><v>6000000</v></c>' +
        '<c r="E12"><v>466</v></c>' +
        '<c r="F12" s="3"><v>1.5E+16</v></c>' +
        '</row>',
    });

    const sheet = await readStatementFile(bytes, 'statement.xlsx');
    const mapping = findColumns(sheet);
    expect(mapping).not.toBeNull();
    const parsed = readStatementRows(sheet, mapping as NonNullable<typeof mapping>);
    expect(parsed?.rows[0]).toMatchObject({
      moneyIn: '2000000',
      balance: '5000000',
      reference: '456',
      counterpartyAccount: '0123456789',
    });
    expect(parsed?.rows[1]?.date).toBe('46268');
    expect(parsed?.rows.map((r) => r.counterpartyAccount)).toEqual([
      '0123456789',
      '000042',
      '0'.repeat(27) + '123',
      '1234',
      '1234',
      '12345',
      '-12345',
      '123.45',
      '12345678901',
      '0123456789',
      '1.5E+16',
    ]);
  });

  it('leaves unrelated callers like contact import unaffected by all-zero number formats', async () => {
    const bytes = buildStyledXlsx({
      stylesXml: STYLES_WITH_ALL_ZEROS,
      sheetRowsXml:
        '<row r="1"><c r="A1" t="inlineStr"><is><t>Tên</t></is></c><c r="B1" t="inlineStr"><is><t>Mã số thuế</t></is></c></row>' +
        '<row r="2"><c r="A2" t="inlineStr"><is><t>Khách A</t></is></c><c r="B2" s="3"><v>123456789</v></c></row>',
    });
    const table = sheetToTable(await readFirstSheet(bytes));
    expect(table.rows).toEqual([['Khách A', '123456789']]);
  });
});
