// SPDX-License-Identifier: AGPL-3.0-only
// The old .xls forms (#13830): the binary workbook, the HTML page and the SpreadsheetML 2003 XML, through the readers that
// take an .xlsx, and the hostile files each of them has to refuse.
import { describe, expect, it } from 'vitest';
import { EXTRACT_LIMITS } from '@ludy/extract-contract';
import { readBankStatement } from '../src/bank-statement.ts';
import { parse } from '../src/parse.ts';
import { readPortalList } from '../src/portal-list.ts';
import { runSandboxed } from '../src/sandbox.ts';
import { readFirstSheet, readSheetAt, XLSX_LIMITS, XlsxError, type Sheet } from '../src/xlsx.ts';
import { STATEMENT_ACCOUNT, STATEMENT_HEADER, statementRows, statementXlsx } from './statement-fixture.ts';
import { biffStream, buildOle, buildXls, record, windows1258, type XlsCell } from './xls-fixture.ts';

const NONE = { recognized: false, accountNumber: null, tooMany: false, rows: [], skipped: [], skippedCount: 0 };
const bytesOf = (text: string) => new TextEncoder().encode(text);
const values = (sheet: Sheet) => sheet.rows.map((row) => [row.rowNo, ...[...row.cells].map(([column, cell]) => [column, cell.kind, cell.value])]);
const xlsRows = () => statementRows() as XlsCell[][];

describe('a binary .xls workbook', () => {
  it('reads each way a cell is stored, numbers as their exact digits', () => {
    const sheet = readFirstSheet(
      buildXls([
        ['Diễn giải', 'plain', 1_500_000, 1234.56, { hundredths: 123456 }, { date: 46266 }],
        [],
        [{ label: 'trong ô' }, { formula: 'kết quả' }, { formula: 0.1 }, { bool: true }, { error: 0x2a }, { zeroPadded: 123456789 }],
        [-7, 12345678901.25, 1e21],
      ]),
    );
    expect(sheet.name).toBe('Sheet1');
    expect(values(sheet)).toEqual([
      [1, [0, 'text', 'Diễn giải'], [1, 'text', 'plain'], [2, 'number', '1500000'], [3, 'number', '1234.56'], [4, 'number', '1234.56'], [5, 'date', '46266']],
      [3, [0, 'text', 'trong ô'], [1, 'text', 'kết quả'], [2, 'number', '0.1'], [3, 'boolean', 'TRUE'], [4, 'text', '#N/A'], [5, 'number', '123456789']],
      [4, [0, 'number', '-7'], [1, 'number', '12345678901.25'], [2, 'number', '1e+21']],
    ]);
    expect(sheet.rows[1]?.cells.get(5)?.pad).toBe(10);
  });

  it('reads a formula that was never calculated as no value, not as 0', () => {
    const sheet = readFirstSheet(buildXls([['x', { neverRun: 0 }, { neverRun: 1500 }, { formula: 0 }]]));
    expect(values(sheet)).toEqual([[1, [0, 'text', 'x'], [2, 'number', '1500'], [3, 'number', '0']]]);
  });

  it('reads several packed numbers in one record, a whole double among them', () => {
    // MULRK: row 0, columns 1 to 3: the integer 5, 12.34 as hundredths, and 1.5 as the high half of a double.
    const packed = Buffer.alloc(24);
    packed.writeUInt16LE(1, 2);
    [(5 << 2) | 2, (1234 << 2) | 3, 0x3ff80000].forEach((rk, i) => packed.writeUInt32LE(rk, 6 + i * 6));
    packed.writeUInt16LE(3, 22);
    expect(values(readFirstSheet(buildXls([], { sheetRecords: [record(0x00bd, packed)] })))).toEqual([[1, [1, 'number', '5'], [2, 'number', '12.34'], [3, 'number', '1.5']]]);
  });

  it.each([11, 16, 40, 41, 8224])('joins shared strings split into records of %i bytes', (splitStringsAt) => {
    const texts = ['Công ty TNHH Một Thành Viên', 'plain latin text that is long enough', '', 'Số dư cuối kỳ', 'x'];
    const sheet = readFirstSheet(buildXls([texts], { splitStringsAt }));
    expect([...(sheet.rows[0]?.cells.values() ?? [])].map((c) => c.value)).toEqual(texts.filter(Boolean));
  });

  it('finds the later worksheets, passing over a chart sheet, and answers null past the last', () => {
    const book = buildXls([['một']], { sheets: [{ name: 'Biểu đồ', rows: [], chart: true }, { name: 'Tháng 9', rows: [['hai']] }], date1904: true });
    expect(readSheetAt(book, 1)).toMatchObject({ name: 'Tháng 9', date1904: true });
    expect(readSheetAt(book, 2)).toBeNull();
  });

  it('does not take the cells of a chart placed on the sheet for the sheet’s own', () => {
    const number = Buffer.alloc(14);
    number.writeDoubleLE(99, 6);
    const chart = [record(0x0809, Buffer.from([0, 6, 0x20, 0]), Buffer.alloc(12)), record(0x0203, number), record(0x000a)];
    expect(values(readFirstSheet(buildXls([[1]], { sheetRecords: chart })))).toEqual([[1, [0, 'number', '1']]]);
  });

  it('reads a statement as the same .xlsx, whatever the size of the file', () => {
    // Under 4096 bytes the workbook is kept in small sectors, over it in ordinary ones.
    const small = buildXls(xlsRows());
    const large = buildXls(xlsRows(), { sheets: [{ name: 'x', rows: Array.from({ length: 600 }, (_, i) => [i, `dòng ${i}`]) }] });
    for (const file of [small, large]) expect(readBankStatement(file)).toEqual(readBankStatement(statementXlsx()));
    expect(readBankStatement(small)).toMatchObject({ recognized: true, accountNumber: STATEMENT_ACCOUNT });
  });

  it('reads a file so large that the list of its sector table runs past the header', () => {
    // 9 MB of records the reader steps over, then the cells.
    const filler = Array.from({ length: 1150 }, () => record(0x0001, Buffer.alloc(8000)));
    const file = buildXls([['cuối', 5]], { sheetRecords: filler });
    expect(new DataView(file.buffer).getUint32(0x48, true)).toBeGreaterThan(0);
    expect(values(readFirstSheet(file))).toEqual([[1, [0, 'text', 'cuối'], [1, 'number', '5']]]);
  });

  it('refuses a string table cut into a flood of tiny records', () => {
    const flood = [record(0x00fc, Buffer.from([1, 0, 0, 0, 1, 0, 0, 0])), ...Array.from({ length: 20_002 }, () => record(0x003c, Buffer.from([0])))];
    expect(() => readFirstSheet(buildXls([], { globalRecords: flood }))).toThrow(XlsxError);
  });

  it('goes through the text reader and the sandboxed process', { timeout: 60_000 }, async () => {
    expect(await parse('xlsx_text', buildXls([['Mã', 'Số tiền'], ['A1', 5000]]))).toMatchObject({ ok: true, sheets: 1, text: '[Sheet: Sheet1]\nMã | Số tiền\nA1 | 5000' });
    expect(await runSandboxed('bank_statement', buildXls(xlsRows()))).toMatchObject({ ok: true, statement: { recognized: true } });
  });

  it('refuses a password, an older version, and a container that is no workbook, each with its reason', () => {
    expect(() => readFirstSheet(buildXls([['x']], { globalRecords: [record(0x002f, Buffer.alloc(6))] }))).toThrow(/mật khẩu/);
    expect(() => readFirstSheet(buildOle('EncryptedPackage', new Uint8Array(64)))).toThrow(/mật khẩu/);
    expect(() => readFirstSheet(buildXls([['x']], { version: 0x0500 }))).toThrow(/chưa được hỗ trợ/);
    expect(() => readFirstSheet(buildXls([['x']], { streamName: 'Book' }))).toThrow(/5\.0\/95/);
    expect(() => readFirstSheet(buildOle('WordDocument', new Uint8Array(64)))).toThrow(/Không phải tệp Excel/);
  });

  it('keeps the row limit, or stops at it and says so', () => {
    const file = buildXls(Array.from({ length: 6 }, (_, i) => [i + 1]));
    expect(() => readFirstSheet(file, { ...XLSX_LIMITS, maxRows: 5 })).toThrow(/hơn 5 dòng/);
    expect(readFirstSheet(file, { ...XLSX_LIMITS, maxRows: 5, truncateRows: true })).toMatchObject({ truncated: true, rows: { length: 5 } });
  });

  it('refuses a file whose sectors loop, repeat or point outside it', () => {
    const file = buildXls(xlsRows(), { sheets: [{ name: 'x', rows: Array.from({ length: 600 }, (_, i) => [i]) }] });
    const view = new DataView(file.buffer);
    const table = 512 + view.getUint32(0x4c, true) * 512;
    const start = 1;
    const patched = (at: number, value: number) => {
      const copy = file.slice();
      new DataView(copy.buffer).setUint32(at, value, true);
      return copy;
    };
    for (const hostile of [
      // The directory chain and the workbook chain back onto themselves.
      patched(table, 0),
      patched(table + start * 4, start),
      // A sector past the end, in the chain, the header's list and the directory's start.
      patched(table + start * 4, 0x7fff_ffff),
      patched(0x4c, 0x00ff_ffff),
      patched(0x30, 0x00ff_ffff),
      // The same table sector listed twice, and a list of table sectors that is its own next.
      patched(0x50, view.getUint32(0x4c, true)),
      patched(0x44, start),
      // A stream that says it is larger than the file.
      patched(512 + 128 + 120, 0x7fff_ffff),
    ]) {
      expect(() => readFirstSheet(hostile)).toThrow(XlsxError);
      expect(readBankStatement(hostile)).toEqual(NONE);
    }
  });

  it('refuses records that run past the stream, a short cell and a string that is not there', () => {
    const stream = biffStream([['x']]);
    expect(() => readFirstSheet(buildOle('Workbook', stream.subarray(0, stream.length - 6)))).not.toThrow(RangeError);
    for (const hostile of [record(0x0203, Buffer.alloc(5)), record(0x00fd, Buffer.concat([Buffer.alloc(6), Buffer.from([9, 0, 0, 0])])), record(0x0204, Buffer.from([0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 65]))]) {
      expect(() => readFirstSheet(buildXls([['x']], { sheetRecords: [hostile] }))).toThrow(XlsxError);
    }
    // A shared table that promises more strings than it holds reads the ones there are.
    expect(() => readFirstSheet(buildXls([], { globalRecords: [record(0x00fc, Buffer.alloc(8, 0xff))] }))).not.toThrow();
  });

  it('answers any damage to the file with an error of its own, never another one or a hang', () => {
    const file = buildXls(xlsRows(), { splitStringsAt: 64 });
    const started = performance.now();
    for (let at = 8; at < file.length; at += 3) {
      const copy = file.slice();
      copy[at] = (copy[at] ?? 0) ^ 0xff;
      try {
        readFirstSheet(copy);
      } catch (error) {
        expect(error, `byte ${at}`).toBeInstanceOf(XlsxError);
      }
    }
    expect(performance.now() - started).toBeLessThan(30_000);
  });
});

const cell = (value: unknown) => `<td>${value === null || value === undefined ? '&nbsp;' : String(value)}</td>`;

describe('an HTML page named .xls', () => {
  // The way a bank's portal writes it: the account and the period in a table of their own, the lines in the next one.
  const page = (head = '<meta http-equiv="Content-Type" content="text/html; charset=utf-8">') =>
    `<!DOCTYPE html><html><head>${head}<title>Sao kê 01/01/2020</title><style>td { color: red }</style></head><body>
     <table><tr><td colspan="6"><b>SAO K&Ecirc; T&Agrave;I KHOẢN</b></td></tr><tr><td>Số tài khoản:</td><td>${STATEMENT_ACCOUNT}</td></tr></table><br>
     <TABLE border=1><TR>${STATEMENT_HEADER.map((h) => `<TH nowrap>${h}</TH>`).join('')}</TR>
     ${statementRows().slice(6, 9).map((row) => `<tr>${row.map(cell).join('')}</tr>`).join('\n')}</TABLE></body></html>`;

  it('steps over the title table to the lines, and still finds the account in it', () => {
    const statement = readBankStatement(bytesOf(page()));
    expect(statement).toMatchObject({ recognized: true, accountNumber: STATEMENT_ACCOUNT, skippedCount: 0 });
    expect(statement.rows.map((r) => [r.rowNo, r.date, r.description, r.moneyIn?.value ?? null, r.moneyOut?.value ?? null])).toEqual([
      [4, '01/09/2026', 'Thu tien hang HD 0001', '2000000', null],
      [5, '02/09/2026', 'Phi quan ly tai khoan', null, '11000'],
      [6, '03/09/2026', 'Tra tien dien', null, '850000'],
    ]);
  });

  it('reads the page in Windows-1258 and UTF-16 too', () => {
    const plain = page('').replace(/&[EA]\w+;/g, 'A');
    const expected = readBankStatement(bytesOf(plain));
    expect(expected.recognized).toBe(true);
    expect(readBankStatement(windows1258(plain))).toEqual(expected);
    expect(readBankStatement(new Uint8Array(Buffer.from(`\ufeff${plain}`, 'utf16le')))).toEqual(expected);
  });

  it('places cells as the page shows them: spans, open tags, a table in a cell, text outside a table', () => {
    const sheet = readFirstSheet(
      bytesOf('<html><h3>Tiêu đề</h3><table><tr><td rowspan=2>A<td colspan="2">B<td>C<tr><td>D<td>E<td>F<tr><td>ngoài<table><tr><td>trong</td></tr></table></td></tr></table>cuối'),
    );
    expect(values(sheet).map(([rowNo, ...cells]) => [rowNo, cells.map((c) => (c as unknown[]).filter((_, i) => i !== 1))])).toEqual([
      [1, [[0, 'Tiêu đề']]],
      [2, [[0, 'A'], [1, 'B'], [3, 'C']]],
      [3, [[1, 'D'], [2, 'E'], [3, 'F']]],
      [4, [[0, 'ngoài']]],
      [5, [[0, 'trong']]],
      [6, [[0, 'cuối']]],
    ]);
  });

  it('takes the exact number Excel keeps next to an amount, never the serial next to a date', () => {
    const sheet = readFirstSheet(bytesOf('<table><tr><td x:num="1500000.25">1,500,000</td><td x:num="46266">01/09/2026</td><td x:num="46266">01.09.2026</td><td>1.500.000</td></tr></table>'));
    expect(values(sheet)).toEqual([[1, [0, 'number', '1500000.25'], [1, 'text', '01/09/2026'], [2, 'text', '01.09.2026'], [3, 'text', '1.500.000']]]);
  });

  it('keeps the shown text when the number next to it is not what it shows', () => {
    const read = (exact: string, shown: string) => readFirstSheet(bytesOf(`<table><tr><td x:num="${exact}">${shown}</td></tr></table>`)).rows[0]?.cells.get(0);
    for (const [exact, shown] of [['123456789', '0123456789'], ['46266', '2026.09.01'], ['46266', '09.2026'], ['46266', '1 9 2026'], ['46266', '9.2026']] as const) {
      expect(read(exact, shown), shown).toEqual({ kind: 'text', value: shown });
    }
    for (const [exact, shown] of [['102010001234', '1.02E+11'], ['1234.567', '1.234,57'], ['-1500000', '(1,500,000)'], ['0.105', '10,5%'], ['1500000', '1.500.000 VND'], ['0.5', '0,5'], ['1500000', '1,500'], ['1234567', '1.2']] as const) {
      expect(read(exact, shown), shown).toEqual({ kind: 'number', value: exact });
    }
  });

  it.each(['colspan="2"', 'colspan = "2"', "COLSPAN='2'", 'colspan=2', 'data-colspan="3" colspan="2"', 'title="colspan=5" colspan=2 colspan=4'])('keeps debit and credit in their columns under a header with %s', (span) => {
    const statement = readBankStatement(
      bytesOf(`<table><tr><td>Ngày</td><td ${span}>Nội dung</td><td>Ghi nợ</td><td>Ghi có</td><td>Số dư</td></tr><tr><td>01/09/2026</td><td>Tra tien dien</td><td>&nbsp</td><td>&nbsp1500000</td><td>&nbsp</td><td>9150000</td></tr></table>`),
    );
    expect(statement.rows[0]).toMatchObject({ moneyIn: null, moneyOut: { value: '1500000' }, balance: { value: '9150000' } });
  });

  it('never joins two numbers of a cell into one, and leaves out what the page hides', () => {
    const read = (cell: string) => readFirstSheet(bytesOf(`<table><tr><td>${cell}</td></tr></table>`)).rows[0]?.cells.get(0)?.value;
    expect(read('500000<br>9500000')).toBe('500000 / 9500000');
    expect(read('<div>500,000</div> <div>-1</div>')).toBe('500,000 / -1');
    expect(read('500000 VND<br>9500000 VND')).toBe('500000 VND / 9500000 VND');
    expect(read('500000 Đ<br>₫9500000')).toBe('500000 Đ / ₫9500000');
    expect(read('500000.<br>VND 9500000')).toBe('500000. / VND 9500000');
    expect(read('500000<hr>9500000')).toBe('500000 / 9500000');
    expect(read('<span hidden>1</span>500')).toBe('500');
    expect(read('01/09/2026<br>10:15:00')).toBe('01/09/2026 10:15:00');
    expect(read('Tra tien<br>dien 9')).toBe('Tra tien dien 9');
    expect(read('<span style="display:none">1500000</span>1500000')).toBe('1500000');
    for (const cell of ['<span style="display: none">1', '<span style="display:none"><span>1</span>2</span>3']) expect(() => read(cell), cell).toThrow(XlsxError);
  });

  it('goes on with the row a table in a cell is in, and with the cells that span rows', () => {
    const sheet = readFirstSheet(bytesOf('<table><tr><td rowspan=2>A</td><td><table><tr><td>x</td></tr><tr><td>y</td></tr></table></td><td>B</td></tr><tr><td>C</td></tr></table>'));
    expect(values(sheet)).toEqual([[1, [0, 'text', 'A'], [2, 'text', 'B']], [2, [0, 'text', 'x']], [3, [0, 'text', 'y']], [4, [1, 'text', 'C']]]);
  });

  it('never runs, keeps or expands anything but text', () => {
    const sheet = readFirstSheet(bytesOf('<table><tr><td>a<script>"<td>x"</script><!-- <td>y --> &lt;b&gt; &amp;nbsp; 1 < 2</td><td><img src="http://evil.test/x.png" onerror="<td>z"></td></tr></table>'));
    expect(values(sheet)).toEqual([[1, [0, 'text', 'a <b> &nbsp; 1 < 2']]]);
    expect(() => readFirstSheet(bytesOf('<!DOCTYPE html [<!ENTITY x SYSTEM "file:///etc/passwd">]><html><table><tr><td>&x;</td></tr></table></html>'))).toThrow(/ENTITY/);
  });

  it('answers a page without a statement as none, and an unreadable one within a pass', () => {
    expect(readBankStatement(bytesOf('<html><body><p>Xin chào</p></body></html>'))).toEqual(NONE);
    expect(readBankStatement(bytesOf('<?xml version="1.0"?><HDon><SHDon>1</SHDon></HDon>'))).toEqual(NONE);
    const started = performance.now();
    for (const piece of ['<td', '<td>', '<table>', '<!--', '<script>', '<td a="', '<td rowspan=99999 colspan=99999>', '&amp', '<', '< ']) {
      try {
        readFirstSheet(bytesOf(`<table>${piece.repeat(200_000)}`));
      } catch (error) {
        expect(error, piece).toBeInstanceOf(XlsxError);
      }
    }
    expect(performance.now() - started).toBeLessThan(20_000);
  });
});

describe('a SpreadsheetML 2003 workbook', () => {
  const workbook = (sheets: string) =>
    `<?xml version="1.0"?><?mso-application progid="Excel.Sheet"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Styles><Style ss:ID="pad"><NumberFormat ss:Format="0000000000"/></Style></Styles>${sheets}</Workbook>`;
  const data = (type: string, value: string) => `<Data ss:Type="${type}">${value}</Data>`;

  it('reads types, skipped rows and cells, merged cells, and not the comments', () => {
    const file = bytesOf(
      workbook(
        `<Worksheet ss:Name="Tháng 9"><Table><Row><Cell ss:MergeAcross="1">${data('String', 'Gộp')}</Cell><Cell>${data('String', 'A &amp; B')}<Comment>${data('String', 'ghi chú')}</Comment></Cell><Cell><Comment>${data('String', 'ghi chú 500000')}</Comment></Cell></Row>
         <Row ss:Index="4"><Cell ss:Index="2">${data('Number', '1500000.50')}</Cell><Cell>${data('DateTime', '2026-09-01T00:00:00.000')}</Cell><Cell/><Cell ss:StyleID="pad">${data('Number', '123')}</Cell><Cell>${data('Boolean', '1')}</Cell></Row></Table></Worksheet>
         <Worksheet ss:Name="Hai"><Table><Row><Cell>${data('String', 'x')}</Cell></Row></Table></Worksheet>`,
      ),
    );
    const sheet = readFirstSheet(file);
    expect(sheet.name).toBe('Tháng 9');
    expect(values(sheet)).toEqual([
      [1, [0, 'text', 'Gộp'], [2, 'text', 'A & B']],
      [4, [1, 'number', '1500000.50'], [2, 'date', '46266'], [4, 'number', '123'], [5, 'boolean', 'TRUE']],
    ]);
    expect(readSheetAt(file, 1)).toMatchObject({ name: 'Hai', rows: { length: 1 } });
    expect(readSheetAt(file, 2)).toBeNull();
  });

  it('reads a statement and a date as the .xlsx reader does', () => {
    const rows = statementRows()
      .map((row) => `<Row>${row.map((value) => (value === null ? '<Cell/>' : `<Cell>${data(typeof value === 'number' ? 'Number' : 'String', String(value))}</Cell>`)).join('')}</Row>`)
      .join('');
    expect(readBankStatement(bytesOf(workbook(`<Worksheet ss:Name="S"><Table>${rows}</Table></Worksheet>`)))).toEqual(readBankStatement(statementXlsx()));
  });

  it('takes a number with a date format for a date, and a named number format for none', () => {
    const cellOf = (format: string) =>
      readFirstSheet(bytesOf(workbook(`<Worksheet ss:Name="S"><Table><Row><Cell ss:StyleID="f">${data('Number', '46266')}</Cell></Row></Table></Worksheet>`).replace('</Styles>', `<Style ss:ID="f"><NumberFormat ss:Format="${format}"/></Style></Styles>`))).rows[0]?.cells.get(0)?.kind;
    for (const format of ['dd/mm/yyyy', 'Short Date']) expect(cellOf(format), format).toBe('date');
    for (const format of ['Currency', 'Standard', 'Fixed', 'General Number', '#,##0']) expect(cellOf(format), format).toBe('number');
  });

  it('refuses an entity, an unclosed tag, a number that is none and rows out of order', () => {
    const sheet = (row: string) => bytesOf(workbook(`<Worksheet ss:Name="S"><Table>${row}</Table></Worksheet>`));
    const doctype = new TextDecoder().decode(sheet('<Row/>')).replace('<Workbook', '<!DOCTYPE x><Workbook');
    for (const file of [
      bytesOf(doctype),
      bytesOf(doctype.replace('<!DOCTYPE x>', '<!DOCTYPE x [<!ENTITY a "b">]>')),
      bytesOf(workbook('<Worksheet ss:Name="S"><Table><Row')),
      sheet(`<Row><Cell>${data('Number', '1,5')}</Cell></Row>`),
      sheet(`<Row><Cell>${data('Number', '15<!-- x -->00')}</Cell></Row>`),
      sheet('<Row ss:Index="5"/><Row ss:Index="2"/>'),
      sheet('<Row ss:Index="99999999"/>'),
    ]) {
      expect(() => readFirstSheet(file)).toThrow(XlsxError);
      expect(readBankStatement(file)).toEqual(NONE);
    }
  });
});

describe('the tax portal’s list as an old .xls', () => {
  it('is read like the .xlsx one', () => {
    const list = readPortalList(
      buildXls([
        ['STT', 'Ký hiệu mẫu số', 'Ký hiệu hóa đơn', 'Số hóa đơn', 'Ngày lập', 'MST người bán', 'Tên người bán', 'Tổng tiền thanh toán'],
        [1, 1, 'C26TAA', 12, { date: 46266 }, '0100109106', 'Công ty Mẫu', 1_100_000],
      ]),
    );
    expect(list.rows).toHaveLength(1);
    expect(list.rows[0]).toMatchObject({ series: 'C26TAA', issueDate: '2026-09-01' });
    expect(EXTRACT_LIMITS.maxPortalListRows).toBeGreaterThan(1);
  });
});
