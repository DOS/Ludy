// SPDX-License-Identifier: AGPL-3.0-only
// Client-side preview-first CSV/TSV/XLSX schedule parser, heuristic column matcher, PII-masked column shape builder,
// and deterministic decimal.js row validator for manual cash-forecast items (#13683).
// Runs entirely in the browser (reusing readFirstSheet from ./xlsx.ts for .xlsx with refuseMacros + refuseFormulas),
// so apps/kernel never parses untrusted spreadsheets and EXTRACT_URL stays unset in pilot API containers.
// Zero JS floating-point arithmetic for amounts: every amount, sign, rounding check, and preview total uses decimal.js.
import {
  CASH_FORECAST_IMPORT_COLUMNS_MAX,
  CASH_FORECAST_IMPORT_FIELDS,
  CASH_FORECAST_IMPORT_HEADER_MAX,
  CASH_FORECAST_IMPORT_SAMPLE_MAX,
  CASH_FORECAST_IMPORT_SAMPLES_MAX,
  CASH_FORECAST_ITEM_FIRST_DAY,
  CASH_FORECAST_ITEM_LABEL_MAX,
  CASH_FORECAST_ITEM_LAST_DAY,
  CURRENCY_MINOR_UNITS,
  type CashForecastEnteredCategory,
  type CashForecastEnteredDirection,
  type CashForecastEnteredRecurrence,
  type CashForecastImportColumn,
  type CashForecastImportColumnAssignment,
  type CashForecastImportField,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { isXlsxDate1904, MAX_XLSX_BYTES, readFirstSheet, XlsxError, type SheetRows } from './xlsx.ts';

export const MAX_CASH_FORECAST_CSV_BYTES = 2 * 1024 * 1024;
export const MAX_CASH_FORECAST_IMPORT_ROWS = 1_000;

export type CashForecastImportFileError =
  | 'unsupported_type'
  | 'too_large'
  | 'empty'
  | 'unterminated_quote'
  | 'row_column_overflow'
  | 'macro'
  | 'formula'
  | 'invalid_xlsx';

export interface ParsedScheduleTable {
  headers: string[];
  rows: string[][];
  // Source 1-based spreadsheet row numbers corresponding to `rows` (accurate even after blank rows are skipped).
  rowNumbers: number[];
  // Per-cell origin ('number' for native XLSX numeric cells, 'text' for CSV and string cells).
  cellKinds: Array<Array<'text' | 'number'>>;
  // True when an .xlsx workbook uses Excel's 1904 date system (serials shifted by +1462 days).
  date1904?: boolean | undefined;
  truncated: boolean;
}

export type CashForecastColumnMapping = Record<CashForecastImportField, number | null>;

export interface CashForecastImportDefaults {
  direction: CashForecastEnteredDirection;
  category: CashForecastEnteredCategory;
  recurrence: CashForecastEnteredRecurrence;
}

export type CashForecastImportRowError =
  | 'missing_label'
  | 'label_too_long'
  | 'invalid_amount'
  | 'invalid_date'
  | 'date_out_of_range'
  | 'invalid_end_date'
  | 'end_before_first'
  | 'invalid_direction'
  | 'invalid_category'
  | 'invalid_recurrence';

export interface ParsedImportRowPayload {
  label: string;
  category: CashForecastEnteredCategory;
  direction: CashForecastEnteredDirection;
  amount: string;
  firstDate: string;
  recurrence: CashForecastEnteredRecurrence;
  endDate: string | null;
}

export interface ParsedImportRow {
  rowNo: number;
  rawLabel: string;
  rawAmount: string;
  rawFirstDate: string;
  rawEndDate: string;
  valid: boolean;
  errors: CashForecastImportRowError[];
  payload: ParsedImportRowPayload | null;
}

export interface ParsedImportPreview {
  rows: ParsedImportRow[];
  validCount: number;
  invalidCount: number;
  inflowTotal: string;
  outflowTotal: string;
}

const ZERO = new Decimal(0);
const MAX_AMOUNT_INT_DIGITS = 15;
const CONTROL_CHARS_RE = /\p{Cc}/gu;
const DAY_MS = 86_400_000;
// Excel 1900 epoch (adjusting for the 1900 leap-year bug): 1899-12-30 UTC.
const EXCEL_EPOCH_UTC = Date.UTC(1899, 11, 30);
const ISO_DATE_RE = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/;
const DMY_DATE_RE = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/;
const EXCEL_SERIAL_RE = /^\d{5}(?:\.\d+)?$/;
const CURRENCY_SUFFIX_RE = /\s*(₫|đ|vnd|usd|eur|gbp|sgd|jpy|krw|aud|cad|chf)\s*$/iu;

function suffixMatchesCurrency(rawMarker: string, targetCurrency: string): boolean {
  const token = rawMarker.trim().toUpperCase();
  if (token === 'Đ' || token === '₫') return targetCurrency === 'VND';
  return token === targetCurrency;
}

export function emptyColumnMapping(): CashForecastColumnMapping {
  return {
    label: null,
    category: null,
    direction: null,
    amount: null,
    firstDate: null,
    recurrence: null,
    endDate: null,
  };
}

function stripControls(text: string): string {
  return text.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
}

function foldHeader(text: string): string {
  return stripControls(text)
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/đ/g, 'd')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function countOutsideQuotes(text: string, delimiter: string): number {
  let count = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') i++;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) count++;
  }
  return count;
}

export function parseScheduleCsvText(
  rawText: string,
  forcedDelimiter?: '\t' | ',' | ';',
): { ok: true; table: ParsedScheduleTable } | { ok: false; error: CashForecastImportFileError } {
  const body = rawText.replace(/^\uFEFF/, '');
  if (body.trim() === '') return { ok: false, error: 'empty' };

  const lines = body.split(/\r?\n/);
  const headerLine = lines.find((l) => l.trim() !== '') ?? '';
  const sample = lines.slice(0, 20).join('\n');
  const delimiter =
    forcedDelimiter ??
    ([',', ';', '\t']
      .map((d) => ({
        d,
        headerCount: countOutsideQuotes(headerLine, d),
        sampleCount: countOutsideQuotes(sample, d),
      }))
      // Prefer delimiters actually present in the header row so unquoted commas inside amounts do not beat ';' or '\t'.
      .sort((a, b) => Number(b.headerCount > 0) - Number(a.headerCount > 0) || b.headerCount - a.headerCount || b.sampleCount - a.sampleCount)[0]?.d ?? ',');

  const parsedRows: string[][] = [];
  const rowNumbers: number[] = [];
  const cellKinds: Array<Array<'text' | 'number'>> = [];
  let headerWidth: number | null = null;
  let rawHeaderWidth = 0;
  let sliceWidth = 0;
  let pendingTitleRow: { cells: string[]; rowNo: number } | null = null;
  let rowColumnOverflow = false;
  let row: string[] = [];
  let value = '';
  let quoted = false;
  let fieldStarted = false;
  let sourceRowNo = 1;
  let truncated = false;

  const commitHeader = (cells: string[], rowNo: number) => {
    const nonEmptyCount = cells.reduce((acc, cell) => acc + (cell !== '' ? 1 : 0), 0);
    let lastNonEmpty = -1;
    for (let k = cells.length - 1; k >= 0; k--) {
      if (cells[k] !== '') {
        lastNonEmpty = k;
        break;
      }
    }
    rawHeaderWidth = cells.length;
    // Ignore trailing blank header delimiters when at least 3 columns are named so `label,date,amount,,` cannot hide unquoted amount splits.
    headerWidth = nonEmptyCount >= 3 ? lastNonEmpty + 1 : cells.length;
    sliceWidth = Math.min(headerWidth, CASH_FORECAST_IMPORT_COLUMNS_MAX);
    const headerSlice = cells.slice(0, sliceWidth);
    parsedRows.push(headerSlice);
    rowNumbers.push(rowNo);
    cellKinds.push(headerSlice.map(() => 'text'));
  };

  const pushDataRow = (cells: string[], rowNo: number) => {
    if (headerWidth === null) return;
    if (parsedRows.length < MAX_CASH_FORECAST_IMPORT_ROWS + 1) {
      // Check both total cell count against the raw header width and non-empty cells past the trimmed header width
      // so unquoted splits cannot hide behind blank trailing optional columns (`label,date,amount,note` + `Rent,2026-12-31,500,000,`).
      if (cells.length > rawHeaderWidth || cells.slice(headerWidth).some((cell) => cell !== '')) {
        rowColumnOverflow = true;
      }
      const sliced = cells.slice(0, sliceWidth);
      parsedRows.push(sliced);
      rowNumbers.push(rowNo);
      cellKinds.push(sliced.map(() => 'text'));
    } else {
      truncated = true;
    }
  };

  const pushCell = () => {
    row.push(stripControls(value));
    value = '';
    fieldStarted = false;
  };
  const pushRow = () => {
    pushCell();
    if (row.some((cell) => cell !== '')) {
      if (headerWidth === null) {
        const nonEmptyCount = row.reduce((acc, cell) => acc + (cell !== '' ? 1 : 0), 0);
        if (pendingTitleRow === null && row.length === 1) {
          pendingTitleRow = { cells: row, rowNo: sourceRowNo };
        } else if (pendingTitleRow !== null) {
          // Skip a single-cell title banner above a real multi-column header row (`Plan 2026\nlabel,date,amount\n...`).
          if (nonEmptyCount >= 3 && !looksLikeDataHeaderRow(row)) {
            pendingTitleRow = null;
            commitHeader(row, sourceRowNo);
          } else {
            const title = pendingTitleRow;
            pendingTitleRow = null;
            commitHeader(title.cells, title.rowNo);
            pushDataRow(row, sourceRowNo);
          }
        } else {
          commitHeader(row, sourceRowNo);
        }
      } else {
        pushDataRow(row, sourceRowNo);
      }
    }
    row = [];
    sourceRowNo += 1;
  };

  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quoted) {
      if (ch === '"' && body[i + 1] === '"') {
        value += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        value += ch;
      }
    } else if (ch === '"' && !fieldStarted) {
      quoted = true;
      fieldStarted = true;
    } else if (ch === delimiter) {
      pushCell();
    } else if (ch === '\n') {
      pushRow();
    } else if (ch !== '\r') {
      value += ch;
      if (ch !== ' ' && ch !== '\t') fieldStarted = true;
    }
  }
  if (quoted) return { ok: false, error: 'unterminated_quote' };
  if (fieldStarted || value !== '' || row.length > 0) pushRow();
  if (rowColumnOverflow) return { ok: false, error: 'row_column_overflow' };

  if (parsedRows.length < 2) return { ok: false, error: 'empty' };
  const headers = (parsedRows[0] ?? []).map((h, idx) => h.slice(0, CASH_FORECAST_IMPORT_HEADER_MAX) || `Column ${idx + 1}`);
  return {
    ok: true,
    table: {
      headers,
      rows: parsedRows.slice(1),
      rowNumbers: rowNumbers.slice(1),
      cellKinds: cellKinds.slice(1),
      truncated,
    },
  };
}

export function sheetRowsToScheduleTable(
  sheet: SheetRows,
): { ok: true; table: ParsedScheduleTable } | { ok: false; error: CashForecastImportFileError } {
  const parsedRows: string[][] = [];
  const rowNumbers: number[] = [];
  const cellKinds: Array<Array<'text' | 'number'>> = [];
  let maxCol = -1;
  let truncated = false;

  for (const rowNo of rowNumbersSorted(sheet)) {
    const cells = sheet.get(rowNo);
    if (!cells || cells.size === 0) continue;
    const rowMax = Math.min(Math.max(...cells.keys()), CASH_FORECAST_IMPORT_COLUMNS_MAX - 1);
    const values: string[] = [];
    const kinds: Array<'text' | 'number'> = [];
    for (let c = 0; c <= rowMax; c++) {
      const cell = cells.get(c);
      if (!cell) {
        values.push('');
        kinds.push('text');
      } else {
        const raw = cell.kind === 'number' && cell.pad !== undefined ? cell.value.padStart(cell.pad, '0') : cell.value;
        values.push(stripControls(raw));
        kinds.push(cell.kind === 'number' && cell.pad === undefined ? 'number' : 'text');
      }
    }
    if (!values.some((v) => v !== '')) continue;
    if (parsedRows.length < MAX_CASH_FORECAST_IMPORT_ROWS + 1) {
      parsedRows.push(values);
      rowNumbers.push(rowNo);
      cellKinds.push(kinds);
      if (rowMax > maxCol) maxCol = rowMax;
    } else {
      truncated = true;
    }
  }

  if (parsedRows.length < 2 || maxCol < 0) return { ok: false, error: 'empty' };
  const width = Math.min(maxCol + 1, CASH_FORECAST_IMPORT_COLUMNS_MAX);
  const headerRow = parsedRows[0] ?? [];
  const headers: string[] = [];
  for (let c = 0; c < width; c++) {
    const h = (headerRow[c] ?? '').slice(0, CASH_FORECAST_IMPORT_HEADER_MAX);
    headers.push(h || `Column ${c + 1}`);
  }
  return {
    ok: true,
    table: {
      headers,
      rows: parsedRows.slice(1),
      rowNumbers: rowNumbers.slice(1),
      cellKinds: cellKinds.slice(1),
      truncated,
    },
  };
}

function rowNumbersSorted(sheet: SheetRows): number[] {
  return [...sheet.keys()].sort((a, b) => a - b);
}

export async function parseScheduleFile(
  file: Pick<File, 'name' | 'size' | 'arrayBuffer' | 'text'>,
): Promise<{ ok: true; table: ParsedScheduleTable } | { ok: false; error: CashForecastImportFileError }> {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.xlsx')) {
    if (file.size > MAX_XLSX_BYTES) return { ok: false, error: 'too_large' };
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const sheet = await readFirstSheet(bytes, {
        refuseMacros: true,
        refuseFormulas: true,
      });
      const date1904 = await isXlsxDate1904(bytes);
      const parsed = sheetRowsToScheduleTable(sheet);
      if (parsed.ok && date1904) parsed.table.date1904 = true;
      return parsed;
    } catch (err: unknown) {
      if (err instanceof XlsxError) {
        if (err.reason === 'too_large') return { ok: false, error: 'too_large' };
        if (err.reason === 'macro') return { ok: false, error: 'macro' };
        if (err.reason === 'formula') return { ok: false, error: 'formula' };
      }
      return { ok: false, error: 'invalid_xlsx' };
    }
  }
  if (lower.endsWith('.csv') || lower.endsWith('.tsv') || lower.endsWith('.txt')) {
    if (file.size > MAX_CASH_FORECAST_CSV_BYTES) return { ok: false, error: 'too_large' };
    return parseScheduleCsvText(await file.text(), lower.endsWith('.tsv') ? '\t' : undefined);
  }
  return { ok: false, error: 'unsupported_type' };
}

/** Masks cell values into structural shapes only (NFC-normalized, digits -> '9', letters -> 'a', combining marks dropped, capped at 16 chars) so zero PII or amounts ever leave the browser for AI column suggestion. */
export function maskScheduleSample(raw: string): string {
  const cleaned = stripControls(raw).normalize('NFC');
  if (cleaned === '') return '';
  return Array.from(cleaned)
    .filter((ch) => !/\p{M}/u.test(ch))
    .slice(0, CASH_FORECAST_IMPORT_SAMPLE_MAX)
    .map((ch) => {
      if (/\p{Nd}/u.test(ch)) return '9';
      if (/\p{L}/u.test(ch)) return 'a';
      return ch;
    })
    .join('');
}

const DATA_LIKE_AMOUNT_RE = /^[-+]?\d[\d.,\s]*(?:₫|đ|vnd|usd|eur|gbp|sgd|jpy|krw|aud|cad|chf)?$/iu;
const HEADER_PII_RE = /@|https?:\/\/|www\.|\d{6,}/i;
const HEADER_ALLOWED_WORDS = new Set([
  'label', 'name', 'title', 'description', 'desc', 'memo', 'note', 'notes', 'item', 'items', 'content', 'details', 'particulars', 'subject',
  'amount', 'value', 'total', 'sum', 'price', 'cost', 'money', 'vnd', 'usd', 'eur', 'gbp', 'sgd', 'jpy', 'krw', 'cash', 'inflow', 'outflow',
  'date', 'due', 'start', 'first', 'end', 'until', 'stop', 'expiry', 'scheduled', 'schedule', 'day', 'month', 'quarter', 'period',
  'direction', 'flow', 'in', 'out', 'type', 'category', 'group', 'kind', 'class', 'tag',
  'recurrence', 'repeat', 'repeats', 'frequency', 'freq', 'cycle', 'interval', 'cadence',
  'ten', 'khoan', 'noi', 'dung', 'dien', 'giai', 'mo', 'ta', 'ghi', 'chu', 'muc', 'hang',
  'so', 'tien', 'gia', 'tri', 'tong', 'chi', 'thu', 'chieu', 'vao', 'ra', 'loai', 'nhom', 'danh', 'phan',
  'ngay', 'bat', 'dau', 'ket', 'thuc', 'den', 'han', 'du', 'kien', 'lap', 'lai', 'chu', 'ky', 'tan', 'suat', 'thang', 'quy', 'nam',
  'stt', 'no', 'id', 'code', 'ma', 'ref', 'status', 'trang', 'thai', 'currency', 'loaitien', 'sotien', 'ngaychi', 'ngaythu', 'khach', 'ncc', 'don', 'vi',
]);

/** Detects a headerless file whose first row holds dates or amounts so raw values are masked before calling AI. */
export function looksLikeDataHeaderRow(headers: readonly string[]): boolean {
  return headers.some((raw) => {
    const trimmed = stripControls(raw);
    if (trimmed === '') return false;
    return parseImportDate(trimmed) !== null || DATA_LIKE_AMOUNT_RE.test(trimmed);
  });
}

function isSafeHeaderLabel(raw: string): boolean {
  const trimmed = stripControls(raw);
  if (trimmed === '') return false;
  if (HEADER_PII_RE.test(trimmed)) return false;
  const words = foldHeader(trimmed).split(' ').filter(Boolean);
  if (words.length === 0 || words.length > 5) return false;
  return words.every((w) => HEADER_ALLOWED_WORDS.has(w));
}

export function buildMaskedImportColumns(table: ParsedScheduleTable): CashForecastImportColumn[] {
  const maskAllHeaders = looksLikeDataHeaderRow(table.headers);
  const columns: CashForecastImportColumn[] = [];
  for (let i = 0; i < Math.min(table.headers.length, CASH_FORECAST_IMPORT_COLUMNS_MAX); i++) {
    const rawHeader = (table.headers[i] ?? '').slice(0, CASH_FORECAST_IMPORT_HEADER_MAX);
    // Strict fail-closed PII defense: mask entire row if it looks like data, and mask any header outside the known schedule vocabulary (emails, names, phones, title banners).
    const header = !maskAllHeaders && isSafeHeaderLabel(rawHeader) ? rawHeader : maskScheduleSample(rawHeader);
    const samples: string[] = [];
    for (const row of table.rows) {
      const masked = maskScheduleSample(row[i] ?? '');
      if (masked === '') continue;
      samples.push(masked);
      if (samples.length >= CASH_FORECAST_IMPORT_SAMPLES_MAX) break;
    }
    columns.push({ index: i, header, samples });
  }
  return columns;
}

const HEURISTIC_KEYWORDS: Readonly<Record<CashForecastImportField, readonly string[]>> = {
  endDate: ['end date', 'ngay ket thuc', 'den ngay', 'until', 'ket thuc', 'stop date', 'expiry'],
  firstDate: ['first date', 'start date', 'due date', 'ngay bat dau', 'ngay du kien', 'ngay den han', 'ngay chi', 'ngay thu', 'ngay', 'date', 'han', 'schedule date'],
  amount: ['so tien', 'amount', 'gia tri', 'value', 'total', 'sotien', 'money', 'vnd', 'usd', 'tien'],
  direction: ['chieu tien', 'thu chi', 'loai thu chi', 'chieu', 'direction', 'in out', 'flow'],
  category: ['danh muc', 'phan loai', 'nhom', 'category', 'group', 'khoan muc nhom', 'loai', 'type'],
  recurrence: ['chu ky', 'tan suat', 'lap lai', 'recurrence', 'frequency', 'repeat', 'cycle', 'lap'],
  label: ['noi dung', 'dien giai', 'mo ta', 'ten khoan', 'khoan muc', 'description', 'label', 'name', 'item', 'memo', 'title', 'ten'],
};

// Priority order ensures specific headers ("end date", "first date") match before generic substrings ("date", "label").
const HEURISTIC_ORDER: readonly CashForecastImportField[] = [
  'endDate',
  'firstDate',
  'amount',
  'direction',
  'category',
  'recurrence',
  'label',
];

/** Deterministic bilingual VI/EN heuristic column matcher (used immediately on file load with AI off). */
export function guessCashForecastColumnMapping(headers: readonly string[]): CashForecastColumnMapping {
  const mapping = emptyColumnMapping();
  const usedCols = new Set<number>();
  const folded = headers.map((h) => foldHeader(h));

  // Pass 1: exact match
  for (const field of HEURISTIC_ORDER) {
    for (let col = 0; col < folded.length; col++) {
      if (usedCols.has(col)) continue;
      const h = folded[col] ?? '';
      if (h !== '' && HEURISTIC_KEYWORDS[field].includes(h)) {
        mapping[field] = col;
        usedCols.add(col);
        break;
      }
    }
  }
  // Pass 2: token-bounded phrase match so short Vietnamese tokens ('han', 'ten', 'lap') never match inside unrelated words ('Khách hàng', 'Thành tiền', 'Ngân hàng').
  for (const field of HEURISTIC_ORDER) {
    if (mapping[field] !== null) continue;
    for (let col = 0; col < folded.length; col++) {
      if (usedCols.has(col)) continue;
      const h = folded[col] ?? '';
      if (h === '') continue;
      const padded = ` ${h} `;
      if (HEURISTIC_KEYWORDS[field].some((kw) => padded.includes(` ${kw} `))) {
        mapping[field] = col;
        usedCols.add(col);
        break;
      }
    }
  }
  return mapping;
}

export function applyAiColumnAssignments(
  current: CashForecastColumnMapping,
  assignments: readonly CashForecastImportColumnAssignment[],
  columnCount: number,
): CashForecastColumnMapping {
  const next: CashForecastColumnMapping = { ...current };
  const occupied = new Set<number>();
  for (const item of assignments) {
    if (!Number.isInteger(item.index) || item.index < 0 || item.index >= columnCount) continue;
    if (!(CASH_FORECAST_IMPORT_FIELDS as readonly string[]).includes(item.field)) continue;
    if (occupied.has(item.index)) continue;
    // Clear any field that previously pointed at this column.
    for (const f of CASH_FORECAST_IMPORT_FIELDS) {
      if (next[f] === item.index) next[f] = null;
    }
    next[item.field] = item.index;
    occupied.add(item.index);
  }
  return next;
}

function isValidCalendarDate(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

const EXCEL_1904_OFFSET_DAYS = 1462;

export function parseImportDate(raw: string, date1904 = false): string | null {
  const s = stripControls(raw);
  if (s === '') return null;
  const iso = ISO_DATE_RE.exec(s);
  if (iso) return isValidCalendarDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const dmy = DMY_DATE_RE.exec(s);
  if (dmy) return isValidCalendarDate(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]));
  if (EXCEL_SERIAL_RE.test(s)) {
    const days = Math.floor(Number(s)) + (date1904 ? EXCEL_1904_OFFSET_DAYS : 0);
    if (days >= 36526 && days <= 73415) {
      const d = new Date(EXCEL_EPOCH_UTC + days * DAY_MS);
      return d.toISOString().slice(0, 10);
    }
  }
  return null;
}

export function parseImportAmount(
  raw: string,
  currency: string,
  sourceKind: 'text' | 'number' = 'text',
): { amount: string; negative: boolean; explicitPositive: boolean } | null {
  const code = currency.trim().toUpperCase() || 'VND';
  const rawTrimmed = stripControls(raw);
  const suffixMatch = CURRENCY_SUFFIX_RE.exec(rawTrimmed);
  if (suffixMatch?.[1] && !suffixMatchesCurrency(suffixMatch[1], code)) return null;
  const cleaned = (suffixMatch ? rawTrimmed.slice(0, rawTrimmed.length - suffixMatch[0].length) : rawTrimmed).replace(/\s+/g, '');
  if (cleaned === '') return null;
  let negative = false;
  let explicitPositive = false;
  let body = cleaned;
  if (body.startsWith('-')) {
    negative = true;
    body = body.slice(1);
  } else if (body.startsWith('+')) {
    explicitPositive = true;
    body = body.slice(1);
  }
  if (body === '') return null;

  const units = CURRENCY_MINOR_UNITS[code] ?? 2;
  let canonicalText = body;

  if (sourceKind === 'number') {
    // Native XLSX numeric cells store IEEE-754 floats (e.g. "1234.5599999999999" or "1.5E+7"):
    // guard exponent bounds before calling toFixed() so extreme values like 1e300 cannot hang the UI,
    // then round to 15 significant digits before checking currency minor units (matches project-budget-line-import-dialog.tsx).
    if (!/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(body)) return null;
    try {
      const dec = new Decimal(body);
      if (!dec.isFinite() || dec.lessThanOrEqualTo(0)) return null;
      if (dec.e > MAX_AMOUNT_INT_DIGITS - 1 || dec.e < -(units + 1)) return null;
      const expanded = dec.toSignificantDigits(MAX_AMOUNT_INT_DIGITS, Decimal.ROUND_HALF_UP).toFixed();
      canonicalText = expanded.includes('.') ? expanded.replace(/\.?0+$/, '') : expanded;
    } catch {
      return null;
    }
  } else {
    if (!/^[\d.,]+$/.test(body)) return null;
    const dots = (body.match(/\./g) ?? []).length;
    const commas = (body.match(/,/g) ?? []).length;
    if (dots > 0 && commas > 0) {
      // Whichever separator appears last is the decimal mark; validate strict 3-digit grouping on the other separator.
      const lastDot = body.lastIndexOf('.');
      const lastComma = body.lastIndexOf(',');
      if (lastComma > lastDot) {
        if (!/^\d{1,3}(?:\.\d{3})+,\d+$/.test(body)) return null;
        canonicalText = body.replaceAll('.', '').replace(',', '.');
      } else {
        if (!/^\d{1,3}(?:,\d{3})+\.\d+$/.test(body)) return null;
        canonicalText = body.replaceAll(',', '');
      }
    } else if (dots > 1) {
      if (!/^\d{1,3}(?:\.\d{3})+$/.test(body)) return null;
      canonicalText = body.replaceAll('.', '');
    } else if (commas > 1) {
      if (!/^\d{1,3}(?:,\d{3})+$/.test(body)) return null;
      canonicalText = body.replaceAll(',', '');
    } else if (dots === 1 || commas === 1) {
      const sep = dots === 1 ? '.' : ',';
      const [intPart = '', fracPart = ''] = body.split(sep);
      // On zero-decimal currencies (VND/JPY/KRW), 1..3 non-zero digits + separator + 3 digits is unambiguous thousands grouping ("15.000" -> 15000).
      // On decimal currencies (USD/EUR/etc.), single separator + 3 digits ("1.500" or "1,500") is ambiguous between 1.5 and 1500: reject fail-closed
      // so neither direction is silently corrupted by 1000x (mixed "1,500.00" or XLSX numeric cells still import cleanly).
      if (fracPart.length === 3) {
        if (units === 0 && intPart.length >= 1 && intPart.length <= 3 && !/^0+$/.test(intPart)) {
          canonicalText = `${intPart}${fracPart}`;
        } else {
          return null;
        }
      } else {
        canonicalText = `${intPart}.${fracPart}`;
      }
    }
  }

  if (!/^\d+(?:\.\d+)?$/.test(canonicalText)) return null;
  const [intDigits = '', fracDigits = ''] = canonicalText.split('.');
  const trimmedInt = intDigits.replace(/^0+/, '') || '0';
  // Check precision against untrimmed fractional digits on text cells so trailing zeros never hide an invalid scale.
  const scaleCheckFrac = sourceKind === 'number' ? fracDigits.replace(/0+$/, '') : fracDigits;
  if (trimmedInt.length > MAX_AMOUNT_INT_DIGITS || scaleCheckFrac.length > units) return null;

  const normalized = scaleCheckFrac === '' ? trimmedInt : `${trimmedInt}.${scaleCheckFrac}`;
  const value = new Decimal(normalized);
  if (!value.isFinite() || value.lessThanOrEqualTo(0)) return null;
  return { amount: value.toFixed(), negative, explicitPositive };
}

function parseDirection(raw: string): CashForecastEnteredDirection | null {
  const trimmed = raw.trim();
  if (trimmed === '+') return 'in';
  if (trimmed === '-') return 'out';
  const f = foldHeader(raw);
  if (f === '') return null;
  if (['in', 'inflow', 'receipt', 'thu', 'vao', 'dong tien vao', 'plus', 'income'].includes(f)) return 'in';
  if (['out', 'outflow', 'payment', 'chi', 'ra', 'dong tien ra', 'minus', 'expense'].includes(f)) return 'out';
  return null;
}

function parseCategory(raw: string): CashForecastEnteredCategory | null {
  const accented = stripControls(raw).toLowerCase().normalize('NFC');
  if (accented === '') return null;
  // Distinguish accented Vietnamese 'thuê' (rent) vs 'thuế' (tax) BEFORE stripping diacritics so rent never maps to tax.
  if (['thuê', 'tiền thuê', 'thuê nhà', 'thuê văn phòng'].includes(accented)) return 'rent';
  if (['thuế', 'nộp thuế', 'tiền thuế'].includes(accented)) return 'tax';
  const f = foldHeader(raw);
  if (f === '') return null;
  // Unaccented 'thue' is ambiguous between rent ('thuê') and tax ('thuế'): reject so the user confirms manually.
  if (f === 'thue') return null;
  if (['payroll', 'salary', 'luong', 'tien luong', 'nhan su'].includes(f)) return 'payroll';
  if (['insurance', 'bhxh', 'bao hiem', 'bao hiem xa hoi'].includes(f)) return 'insurance';
  if (['tax', 'nop thue', 'tncn', 'gtgt', 'tndn'].includes(f)) return 'tax';
  if (['rent', 'thue nha', 'mat bang', 'tien thue', 'office rent', 'van phong'].includes(f)) return 'rent';
  if (['loan', 'vay', 'khoan vay', 'tra no vay', 'no vay'].includes(f)) return 'loan';
  if (['other', 'khac', 'chi phi khac', 'thu khac'].includes(f)) return 'other';
  return null;
}

function parseRecurrence(raw: string): CashForecastEnteredRecurrence | null {
  const f = foldHeader(raw);
  if (f === '') return null;
  if (['once', 'one off', 'one time', 'mot lan', '1 lan', 'single'].includes(f)) return 'once';
  if (['monthly', 'month', 'hang thang', 'thang', 'moi thang'].includes(f)) return 'monthly';
  if (['quarterly', 'quarter', 'hang quy', 'quy', 'moi quy'].includes(f)) return 'quarterly';
  return null;
}

function cellAt(row: readonly string[], col: number | null): string {
  if (col === null || col < 0 || col >= row.length) return '';
  return stripControls(row[col] ?? '');
}

export function hasRequiredImportMapping(mapping: CashForecastColumnMapping): boolean {
  return mapping.label !== null && mapping.amount !== null && mapping.firstDate !== null;
}

export function parseCashForecastImportRows(
  table: ParsedScheduleTable,
  mapping: CashForecastColumnMapping,
  defaults: CashForecastImportDefaults,
  currency: string,
): ParsedImportPreview {
  const rows: ParsedImportRow[] = [];
  let validCount = 0;
  let invalidCount = 0;
  let inflowTotal = ZERO;
  let outflowTotal = ZERO;

  // When direction is unmapped and the file contains any negative signed amount, treat unsigned positives as inflows
  // so a signed bank-style schedule (+5M receipt, -3M expense) never turns receipts into outflows.
  const hasSignedNegatives =
    mapping.direction === null &&
    mapping.amount !== null &&
    table.rows.some((r, idx) => {
      const amtKind = table.cellKinds[idx]?.[mapping.amount as number] ?? 'text';
      return parseImportAmount(cellAt(r, mapping.amount), currency, amtKind)?.negative === true;
    });

  for (let i = 0; i < table.rows.length; i++) {
    const rawRow = table.rows[i] ?? [];
    const rowNo = table.rowNumbers[i] ?? i + 2;
    const rawLabel = cellAt(rawRow, mapping.label);
    const rawAmount = cellAt(rawRow, mapping.amount);
    const amountKind = mapping.amount !== null ? (table.cellKinds[i]?.[mapping.amount] ?? 'text') : 'text';
    const rawFirstDate = cellAt(rawRow, mapping.firstDate);
    const rawDirection = cellAt(rawRow, mapping.direction);
    const rawCategory = cellAt(rawRow, mapping.category);
    const rawRecurrence = cellAt(rawRow, mapping.recurrence);
    const rawEndDate = cellAt(rawRow, mapping.endDate);

    const errors: CashForecastImportRowError[] = [];

    if (rawLabel === '') errors.push('missing_label');
    else if (Array.from(rawLabel).length > CASH_FORECAST_ITEM_LABEL_MAX) errors.push('label_too_long');

    const parsedAmount = parseImportAmount(rawAmount, currency, amountKind);
    if (!parsedAmount) errors.push('invalid_amount');

    let direction: CashForecastEnteredDirection = defaults.direction;
    if (mapping.direction !== null && rawDirection !== '') {
      const parsedDir = parseDirection(rawDirection);
      if (!parsedDir) errors.push('invalid_direction');
      else direction = parsedDir;
    } else if (parsedAmount?.negative) {
      // Infer outflow on any negative amount when the direction cell is unmapped or blank so it never becomes an inflow.
      direction = 'out';
    } else if (parsedAmount?.explicitPositive || hasSignedNegatives) {
      direction = 'in';
    }
    if (parsedAmount?.negative && mapping.direction !== null && rawDirection !== '') {
      errors.push('invalid_amount');
    }

    let category: CashForecastEnteredCategory = defaults.category;
    if (mapping.category !== null && rawCategory !== '') {
      const parsedCat = parseCategory(rawCategory);
      if (!parsedCat) errors.push('invalid_category');
      else category = parsedCat;
    }

    let recurrence: CashForecastEnteredRecurrence = defaults.recurrence;
    if (mapping.recurrence !== null && rawRecurrence !== '') {
      const parsedRec = parseRecurrence(rawRecurrence);
      if (!parsedRec) errors.push('invalid_recurrence');
      else recurrence = parsedRec;
    }

    const firstDate = parseImportDate(rawFirstDate, table.date1904 === true);
    if (!firstDate) errors.push('invalid_date');
    else if (firstDate < CASH_FORECAST_ITEM_FIRST_DAY || firstDate > CASH_FORECAST_ITEM_LAST_DAY) {
      errors.push('date_out_of_range');
    }

    let endDate: string | null = null;
    if (recurrence !== 'once' && mapping.endDate !== null && rawEndDate !== '') {
      const parsedEnd = parseImportDate(rawEndDate, table.date1904 === true);
      if (!parsedEnd) errors.push('invalid_end_date');
      else if (parsedEnd < CASH_FORECAST_ITEM_FIRST_DAY || parsedEnd > CASH_FORECAST_ITEM_LAST_DAY) {
        errors.push('date_out_of_range');
      } else if (firstDate !== null && parsedEnd < firstDate) {
        errors.push('end_before_first');
      } else {
        endDate = parsedEnd;
      }
    }

    const valid = errors.length === 0 && parsedAmount !== null && firstDate !== null;
    if (valid) {
      validCount++;
      const amtDec = new Decimal(parsedAmount.amount);
      if (direction === 'in') inflowTotal = inflowTotal.plus(amtDec);
      else outflowTotal = outflowTotal.plus(amtDec);
      rows.push({
        rowNo,
        rawLabel,
        rawAmount,
        rawFirstDate,
        rawEndDate,
        valid: true,
        errors: [],
        payload: {
          label: rawLabel,
          category,
          direction,
          amount: parsedAmount.amount,
          firstDate,
          recurrence,
          endDate,
        },
      });
    } else {
      invalidCount++;
      rows.push({
        rowNo,
        rawLabel,
        rawAmount,
        rawFirstDate,
        rawEndDate,
        valid: false,
        errors,
        payload: null,
      });
    }
  }

  return {
    rows,
    validCount,
    invalidCount,
    inflowTotal: inflowTotal.toFixed(),
    outflowTotal: outflowTotal.toFixed(),
  };
}
