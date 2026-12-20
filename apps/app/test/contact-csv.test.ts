// SPDX-License-Identifier: AGPL-3.0-only
// Reading a contacts CSV in the browser (#2229): delimiters, quotes, header guesses without Vietnamese marks, the rows as the
// server takes them, and the file of rejected rows.
import { describe, expect, it } from 'vitest';
import { COMPANY_SAMPLE_FILENAME, buildCompanySampleCsv, foldHeader, guessMapping, mappedRows, parseContactCsv, rejectsCsv } from '../src/lib/contact-csv.ts';

describe('parseContactCsv', () => {
  it('reads commas, semicolons and tabs, keeping empty cells and dropping blank lines', () => {
    expect(parseContactCsv('Tên,Email\nAn,an@khach.test\n\nBình,\n')).toEqual({ header: ['Tên', 'Email'], rows: [['An', 'an@khach.test'], ['Bình', '']] });
    expect(parseContactCsv('Tên;Email\r\nAn;an@khach.test\r\n').rows).toEqual([['An', 'an@khach.test']]);
    expect(parseContactCsv('Tên\tEmail\nAn\tan@khach.test').rows).toEqual([['An', 'an@khach.test']]);
  });

  it('keeps a delimiter, a quote and a line break inside quoted cells, and drops the byte order mark', () => {
    const parsed = parseContactCsv('﻿Tên,Địa chỉ\n"Công ty ""ABC""","12 Lê Lợi, Quận 1\nTP.HCM"\n');
    expect(parsed.header).toEqual(['Tên', 'Địa chỉ']);
    expect(parsed.rows).toEqual([['Công ty "ABC"', '12 Lê Lợi, Quận 1\nTP.HCM']]);
    // A comma inside quotes does not decide the delimiter.
    expect(parseContactCsv('"a,b,c,d";"e"\n"x";"y"').rows).toEqual([['x', 'y']]);
  });

  it('says so when the file ends inside a quoted cell', () => {
    expect(parseContactCsv('Tên,Email\n"An,an@khach.test\nBình,binh@khach.test').unterminated).toBe(true);
    expect(parseContactCsv('Tên,Email\n"An",an@khach.test').unterminated).toBeUndefined();
  });

  it('picks the delimiter that splits every line the same way, not the one that shows up most', () => {
    // Semicolons separate the cells; the commas are in the addresses.
    const parsed = parseContactCsv('Tên;Địa chỉ;Email\nAn;12 Lê Lợi, Quận 1, TP.HCM;an@khach.test\nBình;5 Hai Bà Trưng, Quận 3, TP.HCM, Việt Nam;binh@khach.test');
    expect(parsed.header).toEqual(['Tên', 'Địa chỉ', 'Email']);
    expect(parsed.rows[1]).toEqual(['Bình', '5 Hai Bà Trưng, Quận 3, TP.HCM, Việt Nam', 'binh@khach.test']);
  });
});

describe('guessMapping', () => {
  it('names the fields from Vietnamese and English headers, with or without marks', () => {
    expect(guessMapping(['Họ và tên', 'Mã số thuế', 'Email', 'Số điện thoại', 'Địa chỉ', 'Loại', 'Ghi chú'])).toEqual(['name', 'taxCode', 'email', 'phone', 'address', 'kind', null]);
    expect(guessMapping(['name', 'tax id', 'e-mail', 'Phone', 'address'])).toEqual(['name', 'taxCode', 'email', 'phone', 'address']);
    expect(foldHeader('  Đia chỉ / Địa-Chỉ ')).toBe('dia chi dia chi');
  });

  it('gives a field to the first header that names it only', () => {
    expect(guessMapping(['Tên', 'Tên khách hàng', 'SĐT'])).toEqual(['name', null, 'phone']);
  });

  it('reads a company column as the Company of a file that names its people, and as the Name of a file that is a list of companies (#2438)', () => {
    expect(guessMapping(['Họ tên', 'Công ty', 'Email'])).toEqual(['name', 'company', 'email']);
    // The people column wins wherever it stands.
    expect(guessMapping(['Công ty', 'Họ và tên', 'SĐT'])).toEqual(['company', 'name', 'phone']);
    expect(guessMapping(['Name', 'Company', 'Tax code'])).toEqual(['name', 'company', 'taxCode']);
    expect(guessMapping(['Tên', 'Tên công ty'])).toEqual(['name', 'company']);
    // A list of companies has no column for people: its company column is the Name, as it always was.
    expect(guessMapping(['Tên công ty', 'MST', 'Email'])).toEqual(['name', 'taxCode', 'email']);
    expect(guessMapping(['Công ty', 'Email'])).toEqual(['name', 'email']);
  });

  it('never maps the employer company field in companies mode and prefers company headers for name (#10659)', () => {
    expect(guessMapping(['Tên công ty', 'Mã số thuế', 'Email', 'Số điện thoại', 'Địa chỉ'], { mode: 'companies' })).toEqual([
      'name',
      'taxCode',
      'email',
      'phone',
      'address',
    ]);
    // Even if a spreadsheet contains both a person header and a company header, companies mode maps the company column to name and skips the person column.
    expect(guessMapping(['Họ tên', 'Tên công ty', 'MST', 'Email'], { mode: 'companies' })).toEqual([
      null,
      'name',
      'taxCode',
      'email',
    ]);
    expect(guessMapping(['Name', 'Company', 'Tax code'], { mode: 'companies' })).toEqual([null, 'name', 'taxCode']);
    // When there is no explicit company header, generic Name / Tên still maps to name.
    expect(guessMapping(['Tên', 'MST', 'Email'], { mode: 'companies' })).toEqual(['name', 'taxCode', 'email']);
  });
});

describe('mappedRows', () => {
  it('takes the mapped cells, trimmed, and leaves the rest empty', () => {
    const rows = [[' An ', 'an@khach.test', '0912 345 678', 'bỏ'], ['Bình', '', '', '']];
    expect(mappedRows(rows, ['name', 'email', 'phone', null])).toEqual([
      { kind: null, name: 'An', taxCode: null, email: 'an@khach.test', phone: '0912 345 678', address: null, company: null },
      { kind: null, name: 'Bình', taxCode: null, email: null, phone: null, address: null, company: null },
    ]);
  });

  it('puts back the zero a spreadsheet took from a company tax code of nine digits, and from nothing else in that column (#2438)', () => {
    const rows = [['An', '301234567'], ['Bình', '301234567'], ['Chi', 'Công ty 123456789']];
    const numeric = [[false, true], [false, false], [false, false]];
    expect(mappedRows(rows, ['name', 'company'], numeric).map((r) => r.company)).toEqual(['0301234567', '301234567', 'Công ty 123456789']);
  });

  it('carries the company cell, trimmed, and leaves an empty one null (#2438)', () => {
    expect(mappedRows([['An', ' Công ty ABC '], ['Bình', '']], ['name', 'company'])).toEqual([
      { kind: null, name: 'An', taxCode: null, email: null, phone: null, address: null, company: 'Công ty ABC' },
      { kind: null, name: 'Bình', taxCode: null, email: null, phone: null, address: null, company: null },
    ]);
  });

  it('applies defaultKind when kind column is absent or blank, while preserving explicit kind values (#10659)', () => {
    // Company rows without a Loại column and with blank MST must stage with kind: 'organization'.
    expect(
      mappedRows(
        [
          ['Công ty TNHH An Phát', '', 'lienhe@anphat.example'],
          ['Công ty Cổ phần Bình Minh', '0312345678', ''],
        ],
        ['name', 'taxCode', 'email'],
        undefined,
        { defaultKind: 'organization' },
      ),
    ).toEqual([
      { kind: 'organization', name: 'Công ty TNHH An Phát', taxCode: null, email: 'lienhe@anphat.example', phone: null, address: null, company: null },
      { kind: 'organization', name: 'Công ty Cổ phần Bình Minh', taxCode: '0312345678', email: null, phone: null, address: null, company: null },
    ]);

    // When an explicit Loại cell is provided, it takes precedence over defaultKind; blank cells still fall back to defaultKind.
    expect(
      mappedRows(
        [
          ['Công ty Mẫu', 'Công ty'],
          ['Công ty Không Ghi Loại', ''],
        ],
        ['name', 'kind'],
        undefined,
        { defaultKind: 'organization' },
      ),
    ).toEqual([
      { kind: 'Công ty', name: 'Công ty Mẫu', taxCode: null, email: null, phone: null, address: null, company: null },
      { kind: 'organization', name: 'Công ty Không Ghi Loại', taxCode: null, email: null, phone: null, address: null, company: null },
    ]);
  });
});

describe('buildCompanySampleCsv (#10659)', () => {
  it('writes UTF-8 BOM formula-safe CSV with 2 fictional Vietnam SME companies that round-trip cleanly', () => {
    expect(COMPANY_SAMPLE_FILENAME).toBe('ludy-companies-template.csv');
    const csv = buildCompanySampleCsv();
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('\r\n');
    const parsed = parseContactCsv(csv);
    expect(parsed.unterminated).toBeUndefined();
    expect(parsed.header).toEqual(['Tên công ty', 'Mã số thuế', 'Email', 'Số điện thoại', 'Địa chỉ']);
    expect(parsed.rows).toHaveLength(2);
    expect(guessMapping(parsed.header, { mode: 'companies' })).toEqual(['name', 'taxCode', 'email', 'phone', 'address']);
    const mapped = mappedRows(parsed.rows, guessMapping(parsed.header, { mode: 'companies' }), undefined, { defaultKind: 'organization' });
    expect(mapped.every((r) => r.kind === 'organization' && r.name.length > 0 && r.email?.endsWith('.example'))).toBe(true);
  });
});

describe('rejectsCsv', () => {
  it('writes the rows with the file columns and a reason, quoting and defusing formulas', () => {
    const csv = rejectsCsv(['Tên', 'Email'], [['=SUM(A1)', 'a,"b"@x.test'], ['Bình']], ['Email chưa đúng', 'Trùng'], 'Lý do');
    expect(csv).toBe('﻿"Tên","Email","Lý do"\r\n"\'=SUM(A1)","a,""b""@x.test","Email chưa đúng"\r\n"Bình","","Trùng"\r\n');
    // Read back, the reason column is there and the formula is text.
    const back = parseContactCsv(csv);
    expect(back.header).toEqual(['Tên', 'Email', 'Lý do']);
    expect(back.rows[0]).toEqual(["'=SUM(A1)", 'a,"b"@x.test', 'Email chưa đúng']);
  });

  it('leaves a phone number or a plain number as it was, so the file can be imported again', () => {
    const csv = rejectsCsv(['Tên', 'Điện thoại', 'Ghi chú'], [['An', '+84 912 345 678', '-5'], ['Bình', '+84 912', '@lệnh']], ['a', 'b'], 'Lý do');
    const back = parseContactCsv(csv);
    expect(back.rows[0]).toEqual(['An', '+84 912 345 678', '-5', 'a']);
    expect(back.rows[1]).toEqual(['Bình', '+84 912', "'@lệnh", 'b']);
  });

  it('escapes signed arithmetic expressions and formula prefixes while keeping plain numbers and spaced phone numbers (#2256)', () => {
    const csv = rejectsCsv(
      ['Tên', 'Giá trị'],
      [
        ['signed-sub', '+1-2'],
        ['signed-add', '-1+2'],
        ['double-neg', '-1-2'],
        ['plus-plus', '+1+2'],
        ['decimal-sub', '+1.5-0.5'],
        ['hyphen-phone', '+84-912-345-678'],
        ['paren-phone', '+84 (912) 345 678'],
        ['comma-signed', '+1,2'],
        ['minus-space', '-1 2'],
        ['eq-formula', '=SUM(A1:A2)'],
        ['at-formula', '@SUM(A1:A2)'],
        ['tab-formula', '\t=1+2'],
        ['cr-formula', '\r=1+2'],
        ['plain-int', '-42'],
        ['plain-dec', '-12.34'],
        ['plain-plus-digits', '+84912345678'],
        ['spaced-phone', '+84 912 345 678'],
        ['local-phone', '0912 345 678'],
      ],
      Array.from({ length: 18 }, () => 'Lý do'),
      'Lý do',
    );
    const back = parseContactCsv(csv);
    expect(back.rows.map(([label, val]) => [label, val])).toEqual([
      ['signed-sub', "'+1-2"],
      ['signed-add', "'-1+2"],
      ['double-neg', "'-1-2"],
      ['plus-plus', "'+1+2"],
      ['decimal-sub', "'+1.5-0.5"],
      ['hyphen-phone', "'+84-912-345-678"],
      ['paren-phone', "'+84 (912) 345 678"],
      ['comma-signed', "'+1,2"],
      ['minus-space', "'-1 2"],
      ['eq-formula', "'=SUM(A1:A2)"],
      ['at-formula', "'@SUM(A1:A2)"],
      ['tab-formula', "'\t=1+2"],
      ['cr-formula', "'\r=1+2"],
      ['plain-int', '-42'],
      ['plain-dec', '-12.34'],
      ['plain-plus-digits', '+84912345678'],
      ['spaced-phone', '+84 912 345 678'],
      ['local-phone', '0912 345 678'],
    ]);
  });
});
