// SPDX-License-Identifier: AGPL-3.0-only
// Bank statements (issues #326 and #2142): finding a bank's Excel or CSV export's columns by their headers, the lines
// under them and the account number above them, so any bank's file can be read without a preset. Pure functions over a
// grid of cells, shared by the browser import (apps/app) and the parsing sandbox that reads a statement forwarded by
// email or dropped in the Inbox (apps/extract), so both find the same columns. Cells are text; the finance module
// decides every rule about their content.
import { Decimal } from './money.ts';

// A cell as the sheet readers give it: a number cell keeps the exact digits Excel stored, a date cell the serial day
// number (kind 'date', the sandbox's reader only), a text cell what was typed.
export interface StatementCell {
  kind: string;
  value: string;
  // What an Excel number cell shows when that is not the stored digits: an all-zero format ("0000000000") keeps the leading zeros of an account on screen only (#2484).
  // Read for the counterparty account, nowhere else.
  shown?: string;
}

// Rows by their 1-based number; cells by 0-based column (A = 0). Missing cells are absent.
export type StatementGrid = ReadonlyMap<number, ReadonlyMap<number, StatementCell>>;

export const STATEMENT_COLUMNS = ['date', 'description', 'moneyIn', 'moneyOut', 'amount', 'balance', 'reference', 'counterpartyAccount'] as const;
export type StatementColumn = (typeof STATEMENT_COLUMNS)[number];

// The 0-based column of each field (null when the file has none) and the header's row number. amount is one signed
// column, used when the file has no separate money in and money out columns.
export interface StatementMapping {
  headerRow: number;
  columns: Record<StatementColumn, number | null>;
}

// Lower case, no Vietnamese marks, single spaces: "Số tiền ghi Nợ" -> "so tien ghi no".
export function headerKey(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Words of the headers Vietnamese banks and their English exports use, most specific first. A header matches a field
// when it contains one of the field's words (or equals one marked exact).
const WORDS: Record<StatementColumn, { contains: string[]; exact?: string[] }> = {
  date: { contains: ['ngay giao dich', 'ngay gd', 'ngay hieu luc', 'ngay hach toan', 'ngay ghi so', 'transaction date', 'value date', 'posting date', 'ngay', 'date'] },
  moneyOut: { contains: ['ghi no', 'phat sinh no', 'so tien no', 'tien ra', 'rut ra', 'debit', 'withdraw'], exact: ['no'] },
  moneyIn: { contains: ['ghi co', 'phat sinh co', 'so tien co', 'tien vao', 'gui vao', 'credit', 'deposit'], exact: ['co'] },
  balance: { contains: ['so du', 'balance'] },
  reference: { contains: ['so tham chieu', 'ma giao dich', 'so giao dich', 'so but toan', 'ma gd', 'so ct', 'transaction id', 'reference', 'ref no'], exact: ['ref'] },
  // The other side's account number (#2402), where a bank's export prints it.
  counterpartyAccount: {
    // Not "tài khoản đối ứng": in accounting that is the contra ledger account, and a ledger export would map its codes. A file that
    // names the bank's counterparty account that way is mapped by hand in the picker.
    contains: ['so tai khoan doi tac', 'tai khoan doi tac', 'stk doi tac', 'so tai khoan nguoi nhan', 'tai khoan nguoi nhan', 'tai khoan thu huong', 'so tai khoan nguoi gui', 'tai khoan nguoi gui', 'counterparty account', 'beneficiary account', 'beneficiary acc', 'sender account'],
  },
  description: { contains: ['noi dung', 'dien giai', 'mo ta', 'chi tiet', 'description', 'remark', 'narrative', 'details'] },
  amount: { contains: ['so tien', 'amount'] },
};
// Fields claimed in this order, so "so tien ghi no" goes to money out before amount can take it.
const CLAIM_ORDER: StatementColumn[] = ['date', 'balance', 'moneyOut', 'moneyIn', 'reference', 'counterpartyAccount', 'description', 'amount'];

const cellText = (cell: StatementCell | undefined) => (cell?.value ?? '').trim();
const cellShownText = (cell: StatementCell | undefined) => (cell?.shown ?? cell?.value ?? '').trim();

function claim(headers: Map<number, string>): Record<StatementColumn, number | null> {
  const columns = Object.fromEntries(STATEMENT_COLUMNS.map((c) => [c, null])) as Record<StatementColumn, number | null>;
  const taken = new Set<number>();
  for (const field of CLAIM_ORDER) {
    const words = WORDS[field];
    for (const word of words.contains) {
      // The name of an account ("Tên tài khoản thụ hưởng") is not its number.
      const hit = [...headers].find(([col, key]) => !taken.has(col) && (key === word || key.includes(word)) && !(field === 'counterpartyAccount' && /(^| )ten( |$)/.test(key)));
      if (hit) {
        columns[field] = hit[0];
        taken.add(hit[0]);
        break;
      }
    }
    if (columns[field] === null && words.exact) {
      const hit = [...headers].find(([col, key]) => !taken.has(col) && words.exact?.includes(key));
      if (hit) {
        columns[field] = hit[0];
        taken.add(hit[0]);
      }
    }
  }
  return columns;
}

// The header row: the first of the first 30 rows that names a date and an amount (money in or out, or a signed
// amount). Banks put a title, the account and the period above it.
export function findColumns(rows: StatementGrid): StatementMapping | null {
  const numbers = [...rows.keys()].sort((a, b) => a - b).slice(0, 30);
  for (const n of numbers) {
    const headers = new Map<number, string>();
    for (const [col, cell] of rows.get(n) ?? []) {
      const key = headerKey(cellText(cell));
      if (key) headers.set(col, key);
    }
    const columns = claim(headers);
    if (columns.date !== null && (columns.moneyIn !== null || columns.moneyOut !== null || columns.amount !== null)) {
      // A file with both sides needs no signed amount column.
      if (columns.moneyIn !== null || columns.moneyOut !== null) columns.amount = null;
      return { headerRow: n, columns };
    }
  }
  return null;
}

// The header text of every column of the header row, for choosing a column by hand.
export function headerLabels(rows: StatementGrid, headerRow: number): Array<{ col: number; label: string }> {
  return [...(rows.get(headerRow) ?? [])]
    .map(([col, cell]) => ({ col, label: cellText(cell) }))
    .filter((h) => h.label !== '')
    .sort((a, b) => a.col - b.col);
}

// One line of the file as read: the text fields cut to the lengths the finance module takes, the amount fields as the
// cells they are (the caller turns a typed text into a plain number; a stored number is taken as it is). moneyIn holds
// the signed amount of a file with one amount column.
export interface StatementLine {
  rowNo: number;
  date: string;
  description: string;
  reference: string;
  // The other side's account number as the cell reads, '' when the file has no such column.
  counterpartyAccount: string;
  moneyIn: StatementCell | undefined;
  moneyOut: StatementCell | undefined;
  balance: StatementCell | undefined;
}

// A row below the header whose date cell held no digit (and is not a totals/balance row) yet carries a transaction
// amount (#2188): never filled down (a totals row also lacks a date and must never become a transaction), returned with
// its 1-based sheet row number and signed decimal amount so both preview and Inbox warn while still importing valid rows.
export const BANK_STATEMENT_SKIPPED_LIMIT = 20;

export interface SkippedStatementRow {
  rowNo: number;
  amount: string | null;
}

export interface StatementSheet {
  lines: StatementLine[];
  skipped: SkippedStatementRow[];
  skippedCount: number;
}

const TOTAL_ROW = /\b(?:tong|cong|total|so du|balance|ket chuyen)\b/;
// Anchored phrases for date, description, and unmapped cells so transaction memos such as "Thanh toán công ty ABC" or
// "Tổng tiền hàng hóa đơn 01" are never mistaken for totals rows.
const SUMMARY_LABELS: readonly RegExp[] = [
  /^tong cong\b/,
  /^cong (?:(?:so )?phat sinh|trong ky|total|tong)\b/,
  /^tong (?:so )?(?:phat sinh|ghi no|ghi co|thu|chi|giao dich)\b/,
  /^tong (?:so )?tien(?: (?:phat sinh|trong ky|ky nay|vnd|d))+(?: \d{1,4})*$/,
  /^tong (?:so )?tien(?: \d{1,4})*$/,
  /^(?:tong|cong)(?: \d{1,4})*$/,
  /^so du (?:dau|cuoi)(?: ky)?\b/,
  /^so du(?: trong ky| (?:opening|closing) balance)?(?:$| (?:vnd|d|\d))/,
  /^(?:opening|closing|ending|beginning) balance\b/,
  /^balance(?: (?:brought|carried) forward)?$/,
  /^(?:ton (?:dau|cuoi)(?: ky)?|dau ky|cuoi ky|ket chuyen|carried forward|brought forward)\b/,
  /^(?:grand |sub ?)totals?(?: \d{1,4})*$/,
  /^totals?(?: (?:debit|debits|credit|credits|amount|amounts|in|out|for (?:the )?period|in period|vnd|usd|eur|d))?(?: \d{1,4})*$/,
];

const GROUPED_AMOUNT = /^-?[1-9]\d{0,2}(?:([.,])\d{3})(?:\1\d{3})*$/;
const PLAIN_NUMBER = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d{1,3})?$/;
const PLAIN_DECIMAL = /^-?\d+(?:\.\d+)?$/;

function statementCellAmount(cell: StatementCell | undefined): { present: boolean; amount: string | null } {
  if (!cell) return { present: false, amount: null };
  const raw = cell.value.trim();
  if (raw === '') return { present: false, amount: null };
  let plain = raw;
  if (cell.kind === 'number') {
    if (!PLAIN_NUMBER.test(plain)) return { present: false, amount: null };
  } else {
    let compact = raw.replace(/[\s\u00a0\u202f]/g, '').replace(/(?:VND|VNĐ|đ|₫)$/i, '');
    if (compact.startsWith('+')) compact = compact.slice(1);
    if (compact === '' || compact === '-' || compact === '\u2013' || compact === '\u2014') return { present: false, amount: null };
    const lastDot = compact.lastIndexOf('.');
    const lastComma = compact.lastIndexOf(',');
    if (lastDot >= 0 && lastComma >= 0) {
      const decimal = lastDot > lastComma ? '.' : ',';
      const group = decimal === '.' ? ',' : '.';
      plain = compact.split(group).join('').replace(decimal, '.');
    } else if (GROUPED_AMOUNT.test(compact)) {
      plain = compact.replace(/[.,]/g, '');
    } else if (lastComma >= 0 && compact.indexOf(',') === lastComma) {
      plain = compact.replace(',', '.');
    } else {
      plain = compact;
    }
    if (!PLAIN_DECIMAL.test(plain)) return { present: false, amount: null };
  }
  const value = new Decimal(plain);
  if (value.isZero()) return { present: false, amount: null };
  if (value.abs().greaterThanOrEqualTo('1e16') || value.decimalPlaces() > 8) return { present: true, amount: null };
  return { present: true, amount: value.toFixed() };
}

const hasSummaryLabel = (key: string): boolean => key !== '' && SUMMARY_LABELS.some((re) => re.test(key));

function isSummaryDate(date: string): boolean {
  const dateKey = headerKey(date);
  return dateKey !== '' && (TOTAL_ROW.test(dateKey) || hasSummaryLabel(dateKey));
}

function isSummaryRow(row: ReadonlyMap<number, StatementCell>, columns: StatementMapping['columns'], date: string): boolean {
  if (isSummaryDate(date)) return true;
  const skipCols = new Set<number>();
  for (const field of ['date', 'moneyIn', 'moneyOut', 'amount', 'balance', 'reference', 'counterpartyAccount'] as const) {
    const col = columns[field];
    if (col !== null) skipCols.add(col);
  }
  for (const [col, cell] of row) {
    if (skipCols.has(col)) continue;
    if (hasSummaryLabel(headerKey(cellText(cell)))) return true;
  }
  return false;
}

function skippedAmountOf(moneyInCell: StatementCell | undefined, moneyOutCell: StatementCell | undefined): { present: boolean; amount: string | null } {
  const moneyIn = statementCellAmount(moneyInCell);
  const moneyOut = statementCellAmount(moneyOutCell);
  if (!moneyIn.present && !moneyOut.present) return { present: false, amount: null };
  if (moneyIn.present && moneyOut.present) return { present: true, amount: null };
  if (moneyIn.present) return { present: true, amount: moneyIn.amount };
  return {
    present: true,
    amount: moneyOut.amount === null ? null : new Decimal(moneyOut.amount).abs().negated().toFixed(),
  };
}

// The lines under the header: every row whose date cell holds a digit (except totals/balance rows carrying a year),
// plus bounded samples and the full count of dateless non-summary rows that hold an amount (#2188). At most maxRows
// lines; null when the file has more.
export function readStatementSheet(
  rows: StatementGrid,
  mapping: StatementMapping,
  maxRows: number,
  maxSkipped = BANK_STATEMENT_SKIPPED_LIMIT,
): StatementSheet | null {
  const { headerRow, columns } = mapping;
  const out: StatementLine[] = [];
  const skipped: SkippedStatementRow[] = [];
  let skippedCount = 0;
  const cell = (row: ReadonlyMap<number, StatementCell>, col: number | null) => (col === null ? undefined : row.get(col));
  const signed = columns.amount !== null && columns.moneyIn === null && columns.moneyOut === null;
  for (const n of [...rows.keys()].sort((a, b) => a - b)) {
    if (n <= headerRow) continue;
    const row = rows.get(n) ?? new Map<number, StatementCell>();
    const date = cellText(cell(row, columns.date));
    const moneyIn = cell(row, signed ? columns.amount : columns.moneyIn);
    const moneyOut = signed ? undefined : cell(row, columns.moneyOut);
    if (!/\d/.test(date)) {
      if (!isSummaryRow(row, columns, date)) {
        const skippedAmount = skippedAmountOf(moneyIn, moneyOut);
        if (skippedAmount.present) {
          skippedCount += 1;
          if (skipped.length < maxSkipped) skipped.push({ rowNo: n, amount: skippedAmount.amount });
        }
      }
      continue;
    }
    // A totals or balance row can carry a year in its label ("Tổng cộng 2026"): it is no line of the statement.
    if (isSummaryDate(date)) continue;
    if (out.length === maxRows) return null;
    out.push({
      rowNo: n,
      date: date.slice(0, 40),
      description: cellText(cell(row, columns.description)).slice(0, 1000),
      reference: cellText(cell(row, columns.reference)).slice(0, 100),
      counterpartyAccount: cellShownText(cell(row, columns.counterpartyAccount)).slice(0, 40),
      moneyIn,
      moneyOut,
      balance: cell(row, columns.balance),
    });
  }
  return { lines: out, skipped, skippedCount };
}

export function statementLines(rows: StatementGrid, mapping: StatementMapping, maxRows: number): StatementLine[] | null {
  return readStatementSheet(rows, mapping, maxRows)?.lines ?? null;
}

// What labels the account number in the rows above the lines. "Số tài khoản", "STK" and "Account number" name the number
// outright; a bare "Tài khoản" is weaker and counts only when no strong label gives one.
const STRONG_LABELS = ['so tai khoan', 'so tk', 'stk', 'account number', 'account no', 'a c no', 'a c number', 'acc no'];
const WEAK_LABELS = ['tai khoan', 'account'];
// A label that names the other side of a transfer or the account's name is never the statement's own account number: the
// beneficiary, a counterpart, a sender or receiver. Such a row above the real label must not decide where the lines go.
const OTHER_PARTY = [
  'thu huong',
  'doi ung',
  'doi tac',
  'nguoi nhan',
  'nguoi gui',
  'nguoi thu',
  'ben nhan',
  'ben gui',
  'ben thu',
  'beneficiary',
  'counterpart',
  'payee',
  'payer',
  'sender',
  'receiver',
  'recipient',
  'from account',
  'to account',
  'ten tai khoan',
  'account name',
  'account holder',
];

// An account number as banks print it: 6 to 20 digits, with spaces, dots or dashes between groups. Anything else (a
// name, a currency, a date) is not one.
function accountDigits(text: string): string | null {
  const compact = text.replace(/[\s.-]/g, '');
  return /^\d{6,20}$/.test(compact) ? compact : null;
}

// The account number the statement is of, from the rows above the header: a cell that names it ("Số tài khoản: 0011
// 0000 0000"), with the number after the colon or in the next cell to its right. It decides which bank account the lines
// go to, so it is read strictly: labels of the other party are skipped, the strongest label wins whatever its row, and a
// file that names two different numbers under equally strong labels names none (null: no account is picked for it).
// Null too when none is found; "Tên tài khoản" (the account's name) and the like are skipped, as their value is no
// number. Only the digits are returned, so "0011 0000 0000", "0011.0000.0000" and "001100000000" are one account.
export function findAccountNumber(rows: StatementGrid, headerRow: number): string | null {
  const found: Array<{ rank: number; digits: string }> = [];
  for (const n of [...rows.keys()].sort((a, b) => a - b)) {
    if (n >= headerRow) break;
    const cells = [...(rows.get(n) ?? [])].sort((a, b) => a[0] - b[0]);
    for (const [index, [, cell]] of cells.entries()) {
      const text = cellText(cell);
      const colon = text.search(/[:：]/);
      const label = headerKey(colon >= 0 ? text.slice(0, colon) : text);
      if (OTHER_PARTY.some((word) => label.includes(word))) continue;
      const rank = STRONG_LABELS.some((word) => label.includes(word)) ? 0 : WEAK_LABELS.some((word) => label.includes(word)) ? 1 : -1;
      if (rank < 0) continue;
      const inline = colon >= 0 ? accountDigits(text.slice(colon + 1)) : null;
      const next = cells[index + 1]?.[1];
      const digits = inline ?? (next ? accountDigits(cellText(next)) : null);
      if (digits) found.push({ rank, digits });
    }
  }
  if (found.length === 0) return null;
  const best = Math.min(...found.map((f) => f.rank));
  const numbers = new Set(found.filter((f) => f.rank === best).map((f) => f.digits));
  return numbers.size === 1 ? ([...numbers][0] ?? null) : null;
}

// How often `delimiter` appears in `text` outside double-quoted cells, by the quote rules parseCsv reads with: a quote
// opens a cell only at its start and "" inside one is a quote character, so a quoted cell full of commas does not make
// comma the file's delimiter.
function countOutsideQuotes(text: string, delimiter: string): number {
  let count = 0;
  let quoted = false;
  let atStart = true;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') i++;
      else if (ch === '"') quoted = false;
      atStart = false;
    } else if (ch === '"' && atStart) {
      quoted = true;
      atStart = false;
    } else if (ch === delimiter) {
      count++;
      atStart = true;
    } else if (ch === '\n') {
      atStart = true;
    } else if (ch !== '\r') {
      atStart = false;
    }
  }
  return count;
}

type CsvRows = Map<number, Map<number, { kind: 'text'; value: string }>>;

// CSV as banks export it: comma, semicolon or tab separated, double quotes around cells that hold one, "" for a quote
// inside. Every cell is text. Rows are numbered from 1, like a sheet. The delimiter is the one that makes the table
// readable: the candidates are tried from the one the first lines use most (outside quotes), and the first that gives a
// header with a date and an amount wins, so a title above the table with many commas, or a table that starts late, does
// not decide it; when none does, the most used one is kept.
export function parseCsv(text: string): CsvRows {
  const body = text.replace(/^﻿/, '');
  const sample = body.split(/\r?\n/).slice(0, 40).join('\n');
  const candidates = [',', ';', '\t'].map((d) => ({ d, n: countOutsideQuotes(sample, d) })).sort((a, b) => b.n - a.n);
  for (const { d } of candidates) {
    const rows = parseCsvWith(body, d);
    if (findColumns(rows)) return rows;
  }
  return parseCsvWith(body, candidates[0]?.d ?? ',');
}

// One pass over the text with a given delimiter.
function parseCsvWith(body: string, delimiter: string): CsvRows {
  const rows: CsvRows = new Map();
  let row = new Map<number, { kind: 'text'; value: string }>();
  let col = 0;
  let value = '';
  let quoted = false;
  let rowNo = 1;
  const endCell = () => {
    if (value.trim() !== '') row.set(col, { kind: 'text', value });
    col++;
    value = '';
  };
  const endRow = () => {
    endCell();
    if (row.size > 0) rows.set(rowNo, row);
    rowNo++;
    row = new Map();
    col = 0;
  };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quoted) {
      if (ch === '"' && body[i + 1] === '"') {
        value += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else value += ch;
    } else if (ch === '"' && value === '') quoted = true;
    else if (ch === delimiter) endCell();
    else if (ch === '\n') endRow();
    else if (ch !== '\r') value += ch;
  }
  if (value !== '' || row.size > 0) endRow();
  return rows;
}
