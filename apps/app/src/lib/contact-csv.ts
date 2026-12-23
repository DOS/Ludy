// SPDX-License-Identifier: AGPL-3.0-only
// Reading a CSV of contacts in the browser (CRM plan 5, step K5, #2229): the delimiter a spreadsheet used, the cells with
// their quotes, the columns a header names (with or without Vietnamese marks), and the file of rows that were not
// imported. Nothing here talks to the server; the rows go to crm.import.stage once the person has mapped the columns.
import { IMPORT_MAX_ROWS, type ImportRowInput } from '@ludy/kernel-contract';
import type { SheetRows } from './xlsx.ts';

export const IMPORT_FIELDS = ['name', 'kind', 'taxCode', 'email', 'phone', 'address', 'company'] as const;
export type ImportField = (typeof IMPORT_FIELDS)[number];
export const COMPANY_IMPORT_FIELDS = ['name', 'kind', 'taxCode', 'email', 'phone', 'address'] as const;
// Most bytes of a file the screen reads (the server takes 2,000 rows).
export const IMPORT_MAX_BYTES = 5 * 1024 * 1024;
export const COMPANY_SAMPLE_FILENAME = 'ludy-companies-template.csv';

export interface ParsedCsv {
  header: string[];
  rows: string[][];
  // The file ended inside a quoted cell: the rest of it became that one cell, so it is not read as contacts.
  unterminated?: true;
  // A spreadsheet has a filled cell past the widest column read: it is refused, not read without that column.
  tooWide?: true;
  // Which cells a spreadsheet stored as numbers (an .xlsx only): a phone or tax code typed without a text format lost its
  // leading zero there, and mappedRows puts it back.
  numeric?: boolean[][];
}

// Comma, semicolon or tab: the one that splits the header and the lines under it into the same number of cells (outside
// quotes), the more the better; failing that, the one the header has most. A comma inside an address does not decide it.
function delimiterOf(text: string): string {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '').slice(0, 20);
  const counts = (d: string) =>
    lines.map((line) => {
      let n = 0;
      let quoted = false;
      for (const ch of line) {
        if (ch === '"') quoted = !quoted;
        else if (ch === d && !quoted) n++;
      }
      return n;
    });
  const scored = [',', ';', '\t'].map((d) => {
    const n = counts(d);
    const head = n[0] ?? 0;
    return { d, head, consistent: head > 0 && n.every((x) => x === head) };
  });
  scored.sort((a, b) => Number(b.consistent) - Number(a.consistent) || b.head - a.head);
  return scored[0]?.d ?? ',';
}

// Every cell is text; empty cells stay empty; blank lines are dropped. The first line is the header.
export function parseContactCsv(raw: string): ParsedCsv {
  const text = raw.replace(/^﻿/, '');
  const delimiter = delimiterOf(text);
  const lines: string[][] = [];
  let row: string[] = [];
  let value = '';
  let quoted = false;
  const endCell = () => {
    row.push(value);
    value = '';
  };
  const endRow = () => {
    endCell();
    if (row.some((c) => c.trim() !== '')) lines.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        value += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else value += ch;
    } else if (ch === '"' && value === '') quoted = true;
    else if (ch === delimiter) endCell();
    else if (ch === '\n') endRow();
    else if (ch !== '\r') value += ch;
  }
  if (value !== '' || row.length > 0) endRow();
  const [header = [], ...rows] = lines;
  return { header: header.map((h) => h.trim()), rows, ...(quoted ? { unterminated: true as const } : {}) };
}

// The first sheet of an .xlsx as the same table a CSV gives: its first row is the header, the rows under it follow in order
// (a row with no cell is skipped, as a blank line of a CSV is). A number cell keeps the exact text it was stored with.
// The widest sheet read and the most rows it is read for: a stray cell far to the right, or tens of thousands of rows, must
// not make a table of millions of cells. One row more than the import takes is read, so the page can say there are too many.
const MAX_SHEET_COLUMNS = 100;
const MAX_SHEET_ROWS = IMPORT_MAX_ROWS + 2;

export function sheetToTable(sheet: SheetRows): ParsedCsv {
  const numbers = [...sheet.keys()].sort((a, b) => a - b);
  const filled = (n: number) => [...(sheet.get(n)?.entries() ?? [])].filter(([, cell]) => cell.value.trim() !== '');
  let tooWide = false;
  // Rows with a cell, in order, up to the cap (the header is the first of them).
  const kept: number[] = [];
  let width = 0;
  for (const n of numbers) {
    const cells = filled(n);
    if (cells.length === 0) continue;
    kept.push(n);
    for (const [c] of cells) {
      if (c >= MAX_SHEET_COLUMNS) tooWide = true;
      else if (c + 1 > width) width = c + 1;
    }
    if (kept.length >= MAX_SHEET_ROWS) break;
  }
  const line = (n: number) => {
    const cells = sheet.get(n) ?? new Map();
    return {
      text: Array.from({ length: width }, (_, c) => (cells.get(c)?.value ?? '').trim()),
      numeric: Array.from({ length: width }, (_, c) => cells.get(c)?.kind === 'number'),
    };
  };
  const [first, ...rest] = kept.map(line);
  return { header: first?.text ?? [], rows: rest.map((l) => l.text), numeric: rest.map((l) => l.numeric), ...(tooWide ? { tooWide: true as const } : {}) };
}

// A header without marks, case or punctuation: "Số điện thoại" and "so dien thoai" are one.
export function foldHeader(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// A header that names a person or a customer; a file with one of these puts the company of each row in the Company column (#2438).
const PERSON_NAME_HEADERS: readonly string[] = ['ten', 'ho ten', 'ho va ten', 'name', 'full name', 'ten khach hang', 'khach hang', 'customer', 'contact'];
// A header that names a company: the Name of a file with nothing else naming a row (a list of companies), the Company of a file that also names its people.
const COMPANY_HEADERS: readonly string[] = ['ten cong ty', 'cong ty', 'company', 'company name', 'don vi', 'ten don vi', 'to chuc', 'organization', 'organisation', 'employer', 'noi lam viec', 'cong ty lam viec'];

const ALIASES: Record<ImportField, readonly string[]> = {
  name: [...PERSON_NAME_HEADERS, ...COMPANY_HEADERS],
  kind: ['loai', 'loai khach hang', 'phan loai', 'kind', 'type', 'loai cong ty hay ca nhan', 'kind company or person'],
  taxCode: ['mst', 'ma so thue', 'ma so thue mst', 'tax code', 'tax id', 'tax', 'vat', 'vat id'],
  email: ['email', 'e mail', 'mail', 'thu dien tu', 'dia chi email'],
  phone: ['dien thoai', 'so dien thoai', 'sdt', 'phone', 'mobile', 'tel', 'di dong', 'phone number'],
  address: ['dia chi', 'address', 'dia chi cong ty'],
  company: COMPANY_HEADERS,
};

// The field each header names, by index, or null: a field is taken by the first header that names it.
export function guessMapping(header: readonly string[], opts?: { mode?: 'people' | 'companies' }): (ImportField | null)[] {
  const folded = header.map(foldHeader);
  const companyMode = opts?.mode === 'companies';
  // A file that has a column naming a person: that one is the Name wherever it stands, and a column naming a company is the Company of each row.
  // A file with no such column (or any file imported on the dedicated Companies import route, #10659) is a list of companies:
  // its company column is the Name and the employer 'company' field is never mapped.
  const peopleFile = !companyMode && folded.some((h) => PERSON_NAME_HEADERS.includes(h));
  const hasCompanyHeader = companyMode && folded.some((h) => COMPANY_HEADERS.includes(h));
  const taken = new Set<ImportField>();
  return folded.map((h) => {
    const field = IMPORT_FIELDS.find((f) => {
      if (taken.has(f) || !ALIASES[f].includes(h)) return false;
      if (f === 'name') {
        if (companyMode) return hasCompanyHeader ? COMPANY_HEADERS.includes(h) : true;
        return peopleFile ? PERSON_NAME_HEADERS.includes(h) : true;
      }
      if (f === 'company') return peopleFile;
      return true;
    });
    if (field) taken.add(field);
    return field ?? null;
  });
}

// Mirrors server-side `kindOf` in modules/crm/src/import.ts so preview/staging custom-field filtering matches commit.
const COMPANY_KIND_WORD = /^(organi[sz]ation|company|business|corp|cong ty|công ty|doanh nghiep|doanh nghiệp|to chuc|tổ chức)$/i;
const PERSON_KIND_WORD = /^(person|individual|ca nhan|cá nhân|khach le|khách lẻ|nguoi|người)$/i;

export function normalizeImportKind(word: string | null, taxCode: string | null): 'organization' | 'person' {
  const w = word?.trim() ?? '';
  if (COMPANY_KIND_WORD.test(w)) return 'organization';
  if (PERSON_KIND_WORD.test(w)) return 'person';
  return taxCode !== null && /^\d{10}(-\d{3})?$/.test(taxCode.trim()) ? 'organization' : 'person';
}

// The rows as crm.import.stage takes them: the mapped cells, the rest empty, one per row of the file in the same order, so
// the row number the server reports is the position in the file (the first row under the header is 1).
export function mappedRows(
  rows: readonly string[][],
  mapping: readonly (ImportField | null)[],
  numeric?: readonly (readonly boolean[])[],
  opts?: { defaultKind?: 'organization' | 'person' },
): ImportRowInput[] {
  return rows.map((cells, r) => {
    const pick = (field: ImportField): string => {
      const at = mapping.indexOf(field);
      const text = at < 0 ? '' : (cells[at] ?? '').trim();
      // A number cell lost the zero a Vietnamese number starts with: a mobile number or a tax code of 9 digits, a landline of 10
      // (028 3812 3456 is stored as 2838123456). A 12-digit number is left alone: it can be an individual's tax code, which is
      // the citizen ID, with no zero to lose. Nothing else is touched.
      if (at < 0 || numeric?.[r]?.[at] !== true) return text;
      const lost = field === 'phone' ? /^(?:\d{9}|[2-8]\d{9})$/.test(text) : field === 'taxCode' || field === 'company' ? /^\d{9}$/.test(text) : false;
      return lost ? `0${text}` : text;
    };
    return {
      kind: pick('kind') || opts?.defaultKind || null,
      name: pick('name'),
      taxCode: pick('taxCode') || null,
      email: pick('email') || null,
      phone: pick('phone') || null,
      address: pick('address') || null,
      company: pick('company') || null,
    };
  });
}

// A cell that a spreadsheet would run as a formula is written as text.
// A plain signed number (such as -5 or -12.34) or a space-separated international phone number (such as +84 912 345 678)
// is left as it was so the rejected-rows file can be fixed and imported again; signed arithmetic expressions such as +1-2,
// -1+2, -1-2 or +84-912-345-678 (which spreadsheets compute as formulas) are escaped (#2256).
const PLAIN_SIGNED_VALUE = /^(?:[+-]\d+(?:\.\d+)?|\+\d+(?: \d+)+)$/;
const safe = (cell: string): string => (/^[=+\-@\t\r]/.test(cell) && !PLAIN_SIGNED_VALUE.test(cell) ? `'${cell}` : cell);
const quote = (cell: string): string => `"${safe(cell).replace(/"/g, '""')}"`;

// The rows that were not imported, as a CSV with the file's own columns and a last column saying why.
export function rejectsCsv(header: readonly string[], rows: readonly string[][], extra: readonly string[], reasonHeader: string): string {
  const lines = [[...header, reasonHeader].map(quote).join(',')];
  rows.forEach((cells, i) => lines.push([...header.map((_, c) => cells[c] ?? ''), extra[i] ?? ''].map(quote).join(',')));
  return `﻿${lines.join('\r\n')}\r\n`;
}

// UTF-8 BOM formula-safe sample CSV with 2 fictional Vietnam SME companies (#10659).
export function buildCompanySampleCsv(): string {
  const header = ['Tên công ty', 'Mã số thuế', 'Email', 'Số điện thoại', 'Địa chỉ'];
  const sampleRows = [
    ['Công ty TNHH Minh Khang', '0312345678', 'lienhe@minhkhang.example', '028 3812 3456', '12 Nguyễn Huệ, Quận 1, TP.HCM'],
    ['Công ty Cổ phần Tân Phát', '0109876543', 'kinhdoanh@tanphat.example', '024 3912 6789', '45 Trần Hưng Đạo, Hoàn Kiếm, Hà Nội'],
  ];
  const lines = [header, ...sampleRows].map((row) => row.map(quote).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
