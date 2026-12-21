// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic PDF bank statement parser for Vietnamese SME banks (Wave 7B-2A, #10904):
// supports extracted text from Vietcombank (VCB), Techcombank (TCB), ACB, MB Bank (MB),
// plus a safe generic fallback detector for date + debit/credit + balance tables.
// Pure functions: zero DB, zero network, zero AI, strict decimal.js arithmetic, bounded limits, ReDoS-safe.
import { isCalendarDate } from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { AMOUNT_LIMIT } from './money.ts';

export const PDF_BANK_CODES = ['VCB', 'TCB', 'ACB', 'MB', 'GENERIC'] as const;
export type PdfBankCode = (typeof PDF_BANK_CODES)[number];

export const PDF_BANK_STATEMENT_MAX_TEXT_CHARS = 250_000;
export const PDF_BANK_STATEMENT_MAX_LINES = 15_000;
export const PDF_BANK_STATEMENT_MAX_LINE_CHARS = 2_000;
export const PDF_BANK_STATEMENT_MAX_ROWS = 5_000;
export const PDF_BANK_STATEMENT_MAX_DESCRIPTION_CHARS = 1_000;
export const PDF_BANK_STATEMENT_MAX_REFERENCE_CHARS = 100;

export interface PdfBankStatementRow {
  rowNo: number;
  date: string;
  description: string;
  reference: string;
  debit: string;
  credit: string;
  balance: string | null;
  counterpartyAccount?: string;
  balanceMismatch?: boolean;
}

export interface PdfBankStatementBalanceMismatch {
  rowNo: number;
  date: string;
  expectedBalance: string;
  actualBalance: string;
}

export interface PdfBankStatementResult {
  recognized: boolean;
  tooMany: boolean;
  truncated: boolean;
  bankCode: PdfBankCode;
  accountNumber: string | null;
  openingBalance: string | null;
  closingBalance: string | null;
  balanceVerified: boolean;
  balanceMismatchCount: number;
  balanceMismatches: PdfBankStatementBalanceMismatch[];
  skippedRowCount: number;
  rows: PdfBankStatementRow[];
  warnings: string[];
}

const FIRST_DAY = '2000-01-01';
const LAST_DAY = '2099-12-31';

// Lowercase ASCII fold without Vietnamese diacritics for deterministic keyword checks.
function foldAscii(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function canonicalDecimal(value: DecimalValue): string {
  return value.isZero() ? '0' : value.toFixed();
}

const INTL_BOTH_RE = /^-?[1-9]\d{0,2}(?:,\d{3})+\.\d{1,2}$/;
const VN_BOTH_RE = /^-?[1-9]\d{0,2}(?:\.\d{3})+,\d{1,2}$/;
const DOT_GROUPED_RE = /^-?[1-9]\d{0,2}(?:\.\d{3})+$/;
const COMMA_GROUPED_RE = /^-?[1-9]\d{0,2}(?:,\d{3})+$/;
const DOT_DECIMAL_RE = /^-?\d{1,16}\.\d{1,2}$/;
const COMMA_DECIMAL_RE = /^-?\d{1,16},\d{1,2}$/;
const PLAIN_INT_RE = /^-?\d{1,16}$/;

/**
 * Strict decimal.js parser for bank statement amounts supporting both Vietnamese
 * (1.234.567 / 1.234.567,00) and international (1,234,567 / 1,234,567.00) separators.
 * Returns null for empty placeholders or invalid strings; never uses JS float math.
 */
export function parseBankStatementTextAmount(raw: string): DecimalValue | null {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === '-' || trimmed === '--' || trimmed === '\u2013') return null;

  let compact = trimmed
    .replace(/[\s\u00a0\u202f]+/g, '')
    .replace(/(?:VND|VNĐ|đ|₫)$/i, '');
  if (compact.startsWith('+')) {
    compact = compact.slice(1);
    // Reject mixed signs such as "+-100".
    if (compact.startsWith('-') || compact.startsWith('+')) return null;
  }
  if (compact === '' || compact === '-') return null;
  if (compact.length > 32) return null;
  if (/[a-zA-Z]/.test(compact)) return null;

  let normalized: string | null = null;
  const hasDot = compact.includes('.');
  const hasComma = compact.includes(',');

  if (hasDot && hasComma) {
    const lastDot = compact.lastIndexOf('.');
    const lastComma = compact.lastIndexOf(',');
    if (lastDot > lastComma && INTL_BOTH_RE.test(compact)) {
      normalized = compact.replace(/,/g, '');
    } else if (lastComma > lastDot && VN_BOTH_RE.test(compact)) {
      normalized = compact.replace(/\./g, '').replace(',', '.');
    } else {
      return null;
    }
  } else if (hasDot) {
    if (DOT_GROUPED_RE.test(compact)) {
      normalized = compact.replace(/\./g, '');
    } else if (DOT_DECIMAL_RE.test(compact)) {
      normalized = compact;
    } else {
      return null;
    }
  } else if (hasComma) {
    if (COMMA_GROUPED_RE.test(compact)) {
      normalized = compact.replace(/,/g, '');
    } else if (COMMA_DECIMAL_RE.test(compact)) {
      normalized = compact.replace(',', '.');
    } else {
      return null;
    }
  } else if (PLAIN_INT_RE.test(compact)) {
    normalized = compact;
  } else {
    return null;
  }

  const value = new Decimal(normalized);
  if (!value.isFinite() || value.abs().greaterThanOrEqualTo(AMOUNT_LIMIT) || value.decimalPlaces() > 2) {
    return null;
  }
  return value;
}

function parseBankStatementDateToken(token: string): string | null {
  const vn = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(token);
  if (vn?.[1] && vn[2] && vn[3]) {
    const iso = `${vn[3]}-${vn[2].padStart(2, '0')}-${vn[1].padStart(2, '0')}`;
    return isCalendarDate(iso) && iso >= FIRST_DAY && iso <= LAST_DAY ? iso : null;
  }
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(token);
  if (isoMatch?.[1] && isoMatch[2] && isoMatch[3]) {
    const iso = `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
    return isCalendarDate(iso) && iso >= FIRST_DAY && iso <= LAST_DAY ? iso : null;
  }
  return null;
}

/**
 * Detects Vietnamese bank template from extracted PDF text.
 */
export function detectPdfBankCode(text: string): PdfBankCode {
  const sample = foldAscii(text.slice(0, 12_000));
  if (
    sample.includes('vietcombank') ||
    sample.includes('ngan hang tmcp ngoai thuong') ||
    sample.includes('bank for foreign trade') ||
    sample.includes('vcb digibiz') ||
    sample.includes('bftvvnvx')
  ) {
    return 'VCB';
  }
  if (
    sample.includes('techcombank') ||
    sample.includes('ngan hang tmcp ky thuong') ||
    sample.includes('technological and commercial joint stock bank') ||
    sample.includes('vtcbvnvx')
  ) {
    return 'TCB';
  }
  if (
    sample.includes('ngan hang tmcp a chau') ||
    sample.includes('asia commercial joint stock bank') ||
    sample.includes('ascbvnvx') ||
    /\bacb\b/.test(sample)
  ) {
    return 'ACB';
  }
  if (
    sample.includes('mb bank') ||
    sample.includes('mbbank') ||
    sample.includes('ngan hang tmcp quan doi') ||
    sample.includes('military commercial joint stock bank') ||
    sample.includes('mscbvnvx')
  ) {
    return 'MB';
  }
  return 'GENERIC';
}

const STATEMENT_CONTEXT_KEYWORDS = [
  'sao ke',
  'so phu',
  'bang ke giao dich',
  'lich su giao dich',
  'chi tiet giao dich tai khoan',
  'bank statement',
  'account statement',
  'statement of account',
  'so du dau ky',
  'opening balance',
  'so du cuoi ky',
  'closing balance',
];

const NON_STATEMENT_KEYWORDS = [
  'hoa don gia tri gia tang',
  'hoa don ban hang',
  'giay nop tien vao ngan sach nha nuoc',
  'giay nop tien vao nsnn',
  'mau so: c1-02/ns',
  'mau so c1-02/ns',
];

interface HeaderLayout {
  headerLineIndex: number;
  creditBeforeDebit: boolean;
  amountsBeforeDescription: boolean;
  singleAmountColumn: boolean;
  delimitedColumns: DelimitedColumnMap | null;
}

interface DelimitedColumnMap {
  delimiter: '|' | '\t';
  dateCol: number;
  refCol: number | null;
  descCol: number | null;
  debitCol: number | null;
  creditCol: number | null;
  amountCol: number | null;
  balanceCol: number | null;
  counterpartyCol: number | null;
}

function isTableHeaderLine(folded: string): boolean {
  const hasDate =
    folded.includes('ngay gd') ||
    folded.includes('ngay giao dich') ||
    folded.includes('ngay hieu luc') ||
    folded.includes('ngay hach toan') ||
    folded.includes('trans date') ||
    folded.includes('transaction date') ||
    folded.includes('value date') ||
    /\bngay\b/.test(folded) ||
    /\bdate\b/.test(folded);
  const hasFlow =
    folded.includes('ghi no') ||
    folded.includes('ghi co') ||
    folded.includes('phat sinh no') ||
    folded.includes('phat sinh co') ||
    folded.includes('so tien no') ||
    folded.includes('so tien co') ||
    folded.includes('rut ra') ||
    folded.includes('gui vao') ||
    folded.includes('tien ra') ||
    folded.includes('tien vao') ||
    folded.includes('debit') ||
    folded.includes('credit') ||
    folded.includes('withdrawal') ||
    folded.includes('deposit') ||
    folded.includes('so tien') ||
    folded.includes('amount');
  const hasBalance = folded.includes('so du') || folded.includes('balance');
  return hasDate && hasFlow && hasBalance;
}

function parseDelimitedHeader(line: string, delimiter: '|' | '\t'): DelimitedColumnMap | null {
  const rawCells = line.split(delimiter).map((c) => foldAscii(c));
  if (rawCells.length < 3) return null;

  let dateCol = -1;
  let refCol: number | null = null;
  let descCol: number | null = null;
  let debitCol: number | null = null;
  let creditCol: number | null = null;
  let amountCol: number | null = null;
  let balanceCol: number | null = null;
  let counterpartyCol: number | null = null;

  for (let i = 0; i < rawCells.length; i += 1) {
    const cell = rawCells[i] ?? '';
    if (!cell) continue;
    if (
      dateCol === -1 &&
      (cell.includes('ngay gd') ||
        cell.includes('ngay giao dich') ||
        cell.includes('ngay hieu luc') ||
        cell.includes('ngay hach toan') ||
        cell.includes('date') ||
        cell === 'ngay')
    ) {
      dateCol = i;
      continue;
    }
    if (
      debitCol === null &&
      (cell.includes('ghi no') ||
        cell.includes('phat sinh no') ||
        cell.includes('so tien no') ||
        cell.includes('rut ra') ||
        cell.includes('tien ra') ||
        cell.includes('debit') ||
        cell.includes('withdrawal') ||
        cell === 'no')
    ) {
      debitCol = i;
      continue;
    }
    if (
      creditCol === null &&
      (cell.includes('ghi co') ||
        cell.includes('phat sinh co') ||
        cell.includes('so tien co') ||
        cell.includes('gui vao') ||
        cell.includes('tien vao') ||
        cell.includes('credit') ||
        cell.includes('deposit') ||
        cell === 'co')
    ) {
      creditCol = i;
      continue;
    }
    if (balanceCol === null && (cell.includes('so du') || cell.includes('balance'))) {
      balanceCol = i;
      continue;
    }
    if (
      refCol === null &&
      (cell.includes('so ct') ||
        cell.includes('so chung tu') ||
        cell.includes('so but toan') ||
        cell.includes('so tham chieu') ||
        cell.includes('ma gd') ||
        cell.includes('ma giao dich') ||
        cell.includes('doc no') ||
        cell.includes('ref'))
    ) {
      refCol = i;
      continue;
    }
    if (
      counterpartyCol === null &&
      (cell.includes('stk doi tac') ||
        cell.includes('tai khoan doi tac') ||
        cell.includes('tai khoan thu huong') ||
        cell.includes('counterparty') ||
        cell.includes('beneficiary acc'))
    ) {
      counterpartyCol = i;
      continue;
    }
    if (
      descCol === null &&
      (cell.includes('noi dung') ||
        cell.includes('dien giai') ||
        cell.includes('mo ta') ||
        cell.includes('chi tiet') ||
        cell.includes('description') ||
        cell.includes('details') ||
        cell.includes('remark') ||
        cell.includes('narrative'))
    ) {
      descCol = i;
      continue;
    }
    if (amountCol === null && (cell.includes('so tien') || cell.includes('amount'))) {
      amountCol = i;
    }
  }

  if (dateCol === -1 || (debitCol === null && creditCol === null && amountCol === null)) {
    return null;
  }
  return {
    delimiter,
    dateCol,
    refCol,
    descCol,
    debitCol,
    creditCol,
    amountCol,
    balanceCol,
    counterpartyCol,
  };
}

function findHeaderLayout(lines: readonly string[]): HeaderLayout | null {
  const limit = Math.min(lines.length, 120);
  for (let i = 0; i < limit; i += 1) {
    const line = lines[i] ?? '';
    if (startsWithTransactionDate(line)) continue;
    const folded = foldAscii(line);
    if (!isTableHeaderLine(folded)) continue;

    const debitPos = Math.min(
      ...['ghi no', 'phat sinh no', 'so tien no', 'tien ra', 'rut ra', 'debit', 'withdrawal'].map((k) => {
        const idx = folded.indexOf(k);
        return idx >= 0 ? idx : Number.MAX_SAFE_INTEGER;
      }),
    );
    const creditPos = Math.min(
      ...['ghi co', 'phat sinh co', 'so tien co', 'tien vao', 'gui vao', 'credit', 'deposit'].map((k) => {
        const idx = folded.indexOf(k);
        return idx >= 0 ? idx : Number.MAX_SAFE_INTEGER;
      }),
    );
    const descPos = Math.min(
      ...['noi dung', 'dien giai', 'description', 'details', 'remark', 'narrative'].map((k) => {
        const idx = folded.indexOf(k);
        return idx >= 0 ? idx : Number.MAX_SAFE_INTEGER;
      }),
    );
    const balancePos = Math.min(
      ...['so du', 'balance'].map((k) => {
        const idx = folded.indexOf(k);
        return idx >= 0 ? idx : Number.MAX_SAFE_INTEGER;
      }),
    );

    const creditBeforeDebit =
      creditPos < Number.MAX_SAFE_INTEGER && debitPos < Number.MAX_SAFE_INTEGER && creditPos < debitPos;
    const amountsBeforeDescription =
      descPos < Number.MAX_SAFE_INTEGER &&
      balancePos < Number.MAX_SAFE_INTEGER &&
      balancePos < descPos;

    let delimitedColumns: DelimitedColumnMap | null = null;
    if (line.includes('|')) {
      delimitedColumns = parseDelimitedHeader(line, '|');
    } else if (line.includes('\t')) {
      delimitedColumns = parseDelimitedHeader(line, '\t');
    }

    const amountKeywordMatches = folded.match(/(?:\bso\s+tien\b|\bamount\b)/g) ?? [];
    const singleAmountColumn = delimitedColumns
      ? delimitedColumns.amountCol !== null &&
        delimitedColumns.debitCol === null &&
        delimitedColumns.creditCol === null
      : amountKeywordMatches.length === 1 &&
        debitPos === Number.MAX_SAFE_INTEGER &&
        creditPos === Number.MAX_SAFE_INTEGER;

    return {
      headerLineIndex: i,
      creditBeforeDebit,
      amountsBeforeDescription,
      singleAmountColumn,
      delimitedColumns,
    };
  }
  return null;
}

const ACCOUNT_LABEL_RE =
  /(?:so\s*tai\s*khoan|so\s*tk|\bstk\b|tai\s*khoan\s+(?:so|khach\s*hang|thanh\s*toan)|tai\s*khoan\s*[:#]|account\s*(?:no\.?|number|#)|a\/c\s*no\.?|acct\s*no\.?)\s*[:#-]?\s*([0-9][0-9 .-]{5,24})/i;

const DATE_OR_PERIOD_CAPTURE_RE = /^(?:\d{1,2}[./-]\d{1,2}[./-]\d{4}|\d{4}-\d{2}-\d{2}|\d{2}[/-]\d{4})$/;

function extractAccountNumber(lines: readonly string[], maxHeaderLines: number): string | null {
  // Scan strictly above the transaction table header so counterparty accounts in descriptions are never captured.
  const limit = Math.min(lines.length, maxHeaderLines);
  const found = new Set<string>();
  for (let i = 0; i < limit; i += 1) {
    const raw = lines[i] ?? '';
    const folded = foldAscii(raw);
    if (folded.includes('ma so thue') || /\bmst\b/.test(folded)) {
      if (!folded.includes('tai khoan') && !folded.includes('account')) continue;
    }
    const match = ACCOUNT_LABEL_RE.exec(folded);
    if (match?.[1]) {
      const captured = match[1].trim();
      if (DATE_OR_PERIOD_CAPTURE_RE.test(captured)) continue;
      // Reject captures that start with a DD.MM.YYYY / DD/MM/YYYY date range (e.g. "01.09.2026 - 30.09.2026").
      if (/^\d{1,2}[./-]\d{1,2}[./-]\d{4}/.test(captured)) continue;
      const digits = captured.replace(/\D/g, '');
      if (digits.length >= 6 && digits.length <= 20) found.add(digits);
    }
  }
  // Fail closed when multiple distinct account numbers appear in header metadata.
  if (found.size !== 1) return null;
  const [only] = [...found];
  return only ?? null;
}

const OPENING_LABELS = [
  'so du dau ky',
  'du dau ky',
  'so du dau',
  'opening balance',
  'beginning balance',
  'brought forward',
  'balance b/f',
];

const CLOSING_LABELS = [
  'so du cuoi ky',
  'du cuoi ky',
  'so du cuoi',
  'closing balance',
  'ending balance',
  'carried forward',
  'balance c/f',
];

const COMPETING_BALANCE_STOP_WORDS = [
  'so du cuoi',
  'du cuoi',
  'closing balance',
  'ending balance',
  'so du dau',
  'du dau',
  'opening balance',
  'beginning balance',
  'tong phat sinh',
  'tong cong',
  'total debit',
  'total credit',
  'trang ',
  'page ',
  'so luong',
];

function extractFirstAmountInSegment(segment: string): DecimalValue | null {
  let bounded = segment;
  for (const stop of COMPETING_BALANCE_STOP_WORDS) {
    const idx = bounded.indexOf(stop);
    if (idx >= 0 && idx < bounded.length) {
      bounded = bounded.slice(0, idx);
    }
  }
  const tokens = bounded.split(/[|\t\s:()]+/).filter(Boolean);
  for (const tok of tokens) {
    if (/^(?:VND|VNĐ|USD|EUR|đ|₫)$/i.test(tok)) continue;
    if (!isLikelyAmountToken(tok)) continue;
    const parsed = parseBankStatementTextAmount(tok);
    if (parsed !== null) return parsed;
  }
  // Accept 1-2 digit positive VND amounts (e.g. small demand-deposit balances < 100 VND)
  // when no formatted or >= 3 digit amount token appears in the bounded segment.
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i] ?? '';
    if (/^(?:VND|VNĐ|USD|EUR|đ|₫)$/i.test(tok)) continue;
    const prev = i > 0 ? (tokens[i - 1] ?? '') : '';
    if (/^(?:ngay|thang|quy|nam|ky|tk|trang|page|so|day|month|quarter|year|no)$/.test(prev)) continue;
    if (!/^\d{1,2}(?:vnd|vnđ|đ|₫)?$/i.test(tok)) continue;
    const parsed = parseBankStatementTextAmount(tok);
    if (parsed !== null && !parsed.isNegative() && !parsed.isZero()) return parsed;
  }
  return null;
}

function isDatedBalanceSummaryLine(
  line: string,
  folded: string,
  labels: readonly string[],
  delimitedCols?: DelimitedColumnMap | null,
): boolean {
  if (delimitedCols && line.includes(delimitedCols.delimiter)) {
    const cells = line.split(delimitedCols.delimiter).map((c) => c.trim());
    const hasLabelCell = cells.some((c) => {
      const fc = foldAscii(c);
      return labels.some((label) => fc.startsWith(label));
    });
    if (!hasLabelCell) return false;
    const debitVal =
      delimitedCols.debitCol !== null ? parseBankStatementTextAmount(cells[delimitedCols.debitCol] ?? '') : null;
    const creditVal =
      delimitedCols.creditCol !== null ? parseBankStatementTextAmount(cells[delimitedCols.creditCol] ?? '') : null;
    const amountVal =
      delimitedCols.amountCol !== null ? parseBankStatementTextAmount(cells[delimitedCols.amountCol] ?? '') : null;
    const hasFlow =
      (debitVal !== null && !debitVal.isZero()) ||
      (creditVal !== null && !creditVal.isZero()) ||
      (amountVal !== null && !amountVal.isZero());
    return !hasFlow;
  }

  const afterDate = folded
    .replace(/^(?:\d{1,5}\s+)?(?:\d{1,2}[/.-]\d{1,2}[/.-]\d{4}|\d{4}-\d{2}-\d{2})(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?[\s|:-]+/, '')
    .trim();
  const matchedLabel = labels.find((label) => afterDate.startsWith(label));
  if (!matchedLabel) return false;

  // Verify zero debit/credit flow on non-delimited dated lines (at most one non-zero balance amount token).
  const tailTokens = afterDate
    .slice(matchedLabel.length)
    .split(/[|\t\s:()]+/)
    .filter(Boolean);
  let nonZeroAmountCount = 0;
  for (const tok of tailTokens) {
    if (/^(?:vnd|vnđ|usd|eur|đ|₫)$/i.test(tok)) continue;
    const parsed = parseBankStatementTextAmount(tok);
    if (parsed !== null && !parsed.isZero()) {
      nonZeroAmountCount += 1;
    }
  }
  return nonZeroAmountCount <= 1;
}

function extractLabeledBalance(
  lines: readonly string[],
  labels: readonly string[],
  delimitedCols?: DelimitedColumnMap | null,
  tableStartIndex = 0,
): string | null {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const folded = foldAscii(line);
    if (
      i >= tableStartIndex &&
      hasTransactionDate(line, delimitedCols) &&
      !isDatedBalanceSummaryLine(line, folded, labels, delimitedCols)
    ) {
      continue;
    }
    const matches: Array<{ pos: number; len: number }> = [];
    for (const label of labels) {
      const pos = folded.indexOf(label);
      if (pos >= 0) matches.push({ pos, len: label.length });
    }
    matches.sort((a, b) => a.pos - b.pos || b.len - a.len);
    for (const m of matches) {
      const tail = folded.slice(m.pos + m.len);
      const amount = extractFirstAmountInSegment(tail);
      if (amount !== null) return canonicalDecimal(amount);
    }
  }
  return null;
}

const FOOTER_OR_NOISE_PATTERNS = [
  'so du dau ky',
  'so du cuoi ky',
  'opening balance',
  'closing balance',
  'tong phat sinh',
  'tong cong',
  'total debit',
  'total credit',
  'trang ',
  'page ',
  'ngay in',
  'print date',
  'printed on',
  'chung tu nay duoc in tu dong',
  'this statement is computer generated',
  'nguoi lap bieu',
  'kiem soat vien',
  'giam doc',
];

function isNonContinuationLine(line: string): boolean {
  const folded = foldAscii(line);
  if (!folded) return true;
  if (isTableHeaderLine(folded)) return true;
  if (/^[-=_*.\s]+$/.test(folded)) return true;
  return FOOTER_OR_NOISE_PATTERNS.some((kw) => folded.startsWith(kw) || folded.includes(` ${kw}`));
}

const REFERENCE_TOKEN_RE = /^(?:(?:FT|VCB|TCB|ACB|MB|GD|CT|REF|TXN|TRN)[A-Z0-9._-]{4,32}|\d{4}\.\d{4,12}|[A-Z]{2,4}\d{6,20}[A-Z0-9]*)$/i;

function isReferenceToken(token: string): boolean {
  if (token.length > 40) return false;
  return REFERENCE_TOKEN_RE.test(token);
}

const TIME_TOKEN_RE = /^\d{1,2}:\d{2}(?::\d{2})?$/;

function isDebitHint(text: string): boolean {
  const folded = foldAscii(text);
  return (
    folded.includes('ghi no') ||
    folded.includes('phi ') ||
    folded.includes('rut tien') ||
    folded.includes('thanh toan') ||
    folded.includes('chi ') ||
    folded.includes('debit')
  );
}

function isCreditHint(text: string): boolean {
  const folded = foldAscii(text);
  return (
    folded.includes('ghi co') ||
    folded.includes('nhan tien') ||
    folded.includes('nop tien') ||
    folded.includes('lai tien gui') ||
    folded.includes('credit')
  );
}

interface ParsedLineCandidate {
  date: string;
  description: string;
  reference: string;
  debit: DecimalValue | null;
  credit: DecimalValue | null;
  balance: DecimalValue | null;
  counterpartyAccount?: string;
  // Set when a 2-amount row had no explicit +/- sign so direction can be resolved in chronological order.
  unresolvedTwoAmount?: {
    amountRaw: string;
    amountVal: DecimalValue;
    signedColumn: boolean;
  };
}

function resolveTwoAmountSides(
  amountRaw: string,
  amountVal: DecimalValue,
  balanceVal: DecimalValue,
  prevBalance: DecimalValue | null,
  description: string,
  signedColumn = false,
): { debit: DecimalValue | null; credit: DecimalValue | null } | null {
  const trimmed = amountRaw.trim();
  if (trimmed.startsWith('-')) {
    return { debit: amountVal.abs(), credit: null };
  }
  if (trimmed.startsWith('+')) {
    return { debit: null, credit: amountVal.abs() };
  }
  const absAmount = amountVal.abs();
  if (prevBalance !== null) {
    if (prevBalance.plus(absAmount).equals(balanceVal)) {
      return { debit: null, credit: absAmount };
    }
    if (prevBalance.minus(absAmount).equals(balanceVal)) {
      return { debit: absAmount, credit: null };
    }
  }
  if (signedColumn) {
    // In an explicit signed Amount column without '-', a positive figure is a credit.
    return { debit: null, credit: absAmount };
  }
  if (isCreditHint(description) && !isDebitHint(description)) {
    return { debit: null, credit: absAmount };
  }
  if (isDebitHint(description) && !isCreditHint(description)) {
    return { debit: absAmount, credit: null };
  }
  if (
    prevBalance !== null &&
    !balanceVal.equals(prevBalance)
  ) {
    if (balanceVal.greaterThan(prevBalance)) return { debit: null, credit: absAmount };
    return { debit: absAmount, credit: null };
  }
  // Never silently guess debit when no opening/previous balance, sign, or description hint establishes direction.
  return null;
}

function parseDelimitedRow(
  line: string,
  cols: DelimitedColumnMap,
  prevBalance: DecimalValue | null,
): ParsedLineCandidate | null {
  const cells = line.split(cols.delimiter).map((c) => c.trim());
  const dateCell = cells[cols.dateCol] ?? '';
  const dateToken = dateCell.split(/\s+/)[0] ?? '';
  const date = parseBankStatementDateToken(dateToken);
  if (!date) return null;

  const reference =
    cols.refCol !== null ? (cells[cols.refCol] ?? '').slice(0, PDF_BANK_STATEMENT_MAX_REFERENCE_CHARS) : '';
  const description =
    cols.descCol !== null ? (cells[cols.descCol] ?? '').slice(0, PDF_BANK_STATEMENT_MAX_DESCRIPTION_CHARS) : '';
  const balance = cols.balanceCol !== null ? parseBankStatementTextAmount(cells[cols.balanceCol] ?? '') : null;

  let debit: DecimalValue | null = null;
  let credit: DecimalValue | null = null;
  let unresolvedTwoAmount: ParsedLineCandidate['unresolvedTwoAmount'];

  if (cols.debitCol !== null || cols.creditCol !== null) {
    const rawDebit = cols.debitCol !== null ? parseBankStatementTextAmount(cells[cols.debitCol] ?? '') : null;
    const rawCredit = cols.creditCol !== null ? parseBankStatementTextAmount(cells[cols.creditCol] ?? '') : null;
    debit = rawDebit && !rawDebit.isZero() ? rawDebit.abs() : null;
    credit = rawCredit && !rawCredit.isZero() ? rawCredit.abs() : null;
  } else if (cols.amountCol !== null) {
    const amountRaw = cells[cols.amountCol] ?? '';
    const amountVal = parseBankStatementTextAmount(amountRaw);
    if (!amountVal || amountVal.isZero()) return null;
    if (balance !== null) {
      const trimmedAmt = amountRaw.trim();
      const hasExplicitSign = trimmedAmt.startsWith('-') || trimmedAmt.startsWith('+');
      if (!hasExplicitSign) {
        unresolvedTwoAmount = { amountRaw, amountVal, signedColumn: true };
      }
      const resolved = resolveTwoAmountSides(amountRaw, amountVal, balance, prevBalance, description, true);
      if (resolved) {
        debit = resolved.debit;
        credit = resolved.credit;
      }
    } else if (amountVal.isNegative()) {
      debit = amountVal.abs();
    } else {
      credit = amountVal;
    }
  }

  if (!debit && !credit) return null;
  if (debit && credit) return null;

  let counterpartyAccount: string | undefined;
  if (cols.counterpartyCol !== null) {
    const digits = (cells[cols.counterpartyCol] ?? '').replace(/[\s.-]/g, '');
    if (/^\d{6,20}$/.test(digits)) counterpartyAccount = digits;
  }

  return {
    date,
    description,
    reference,
    debit,
    credit,
    balance,
    ...(counterpartyAccount ? { counterpartyAccount } : {}),
    ...(unresolvedTwoAmount ? { unresolvedTwoAmount } : {}),
  };
}

function isZeroPlaceholder(token: string): boolean {
  return token === '-' || token === '--' || token === '\u2013';
}

function parseCellAmountOrPlaceholder(token: string): DecimalValue | null {
  if (isZeroPlaceholder(token)) return new Decimal(0);
  const parsed = parseBankStatementTextAmount(token);
  if (parsed === null) return null;
  if (isLikelyAmountToken(token)) return parsed;
  // Accept 1-2 digit positive VND amounts (e.g. monthly demand-deposit interest < 100 VND)
  // in 3-amount [Debit, Credit, Balance] rows.
  if (!parsed.isNegative() && !parsed.isZero() && /^\d{1,2}(?:vnd|vnđ|đ|₫)?$/i.test(token.trim())) {
    return parsed;
  }
  return null;
}

function parseThreeAmountBalance(
  token: string,
  t0: string,
  t1: string,
  a0: DecimalValue,
  a1: DecimalValue,
  prevBalance: DecimalValue | null,
  isLeading: boolean,
): DecimalValue | null {
  if (isLikelyAmountToken(token)) return parseBankStatementTextAmount(token);
  const parsed = parseBankStatementTextAmount(token);
  if (parsed === null || parsed.isNegative()) return null;
  if (!/^\d{1,2}(?:vnd|vnđ|đ|₫)?$/i.test(token.trim())) return null;
  // In leading [Debit, Credit, Balance] layouts or when either flow cell is an explicit "0" (not a bare hyphen
  // in a description), accept small 1-2 digit balances directly so newest-first statements verify chronologically.
  const hasExplicitZero = t0 === '0' || t0 === '0.00' || t0 === '0,00' || t1 === '0' || t1 === '0.00' || t1 === '0,00';
  if (isLeading || hasExplicitZero) return parsed;
  if (prevBalance !== null) {
    const delta = a0.isZero() ? a1.abs() : a0.abs();
    if (prevBalance.plus(delta).equals(parsed) || prevBalance.minus(delta).equals(parsed)) {
      return parsed;
    }
  }
  return null;
}

function isLikelyAmountToken(token: string): boolean {
  // Require either formatted separators, explicit +/- sign, decimal point, '0', or >= 3 digits
  // so small integers like row numbers ("1", "2") are not confused with transaction amounts.
  if (token === '0' || token === '0.00' || token === '0,00') return true;
  if (parseBankStatementTextAmount(token) === null) return false;
  if (token.includes('.') || token.includes(',') || token.startsWith('+') || token.startsWith('-')) return true;
  const digits = token.replace(/\D/g, '');
  return digits.length >= 3;
}

function assignThreeAmounts(
  t0: DecimalValue,
  t1: DecimalValue,
  t2: DecimalValue,
  creditBeforeDebit: boolean,
): { debit: DecimalValue | null; credit: DecimalValue | null; balance: DecimalValue } | null {
  const first = creditBeforeDebit ? t1 : t0;
  const second = creditBeforeDebit ? t0 : t1;
  const debit = !first.isZero() ? first.abs() : null;
  const credit = !second.isZero() ? second.abs() : null;
  if (!debit && !credit) return null;
  if (debit && credit) return null;
  return { debit, credit, balance: t2 };
}

function parseSpaceSeparatedRow(
  line: string,
  layout: {
    creditBeforeDebit: boolean;
    amountsBeforeDescription: boolean;
    singleAmountColumn: boolean;
    bankCode: PdfBankCode;
  },
  prevBalance: DecimalValue | null,
): ParsedLineCandidate | null {
  const tokens = line.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 3) return null;

  let idx = 0;
  // Optional leading STT row index (e.g. MB Bank: "1 01/09/2026 ...").
  if (/^\d{1,5}$/.test(tokens[0] ?? '') && parseBankStatementDateToken(tokens[1] ?? '') !== null) {
    idx = 1;
  }

  const date = parseBankStatementDateToken(tokens[idx] ?? '');
  if (!date) return null;
  idx += 1;

  // Optional transaction timestamp right after the date (e.g. "09:15:22").
  if (idx < tokens.length && TIME_TOKEN_RE.test(tokens[idx] ?? '')) {
    idx += 1;
  }

  // Optional second date (e.g. ACB effective date + transaction date: "01/09/2026 01/09/2026 ...").
  if (idx < tokens.length && parseBankStatementDateToken(tokens[idx] ?? '') !== null) {
    idx += 1;
    if (idx < tokens.length && TIME_TOKEN_RE.test(tokens[idx] ?? '')) {
      idx += 1;
    }
  }

  const rest = tokens.slice(idx);
  if (rest.length < 2) return null;

  let reference = '';
  let work = rest;

  // Extract leading reference token if present (e.g. VCB "5201.12345", MB "FT262440001").
  if (work.length >= 3 && isReferenceToken(work[0] ?? '') && !isLikelyAmountToken(work[0] ?? '')) {
    reference = (work[0] ?? '').slice(0, PDF_BANK_STATEMENT_MAX_REFERENCE_CHARS);
    work = work.slice(1);
  }

  // Helper to try matching leading amounts: [Debit, Credit, Balance, ...Description] or [Amount, Balance, ...Description]
  const tryLeading = (): ParsedLineCandidate | null => {
    if (!layout.singleAmountColumn && work.length >= 3) {
      const t0 = work[0] ?? '';
      const t1 = work[1] ?? '';
      const t2 = work[2] ?? '';
      const a0 = parseCellAmountOrPlaceholder(t0);
      const a1 = parseCellAmountOrPlaceholder(t1);
      const a2 =
        a0 !== null && a1 !== null
          ? parseThreeAmountBalance(t2, t0, t1, a0, a1, prevBalance, true)
          : null;
      if (a0 !== null && a1 !== null && a2 !== null) {
        const assigned = assignThreeAmounts(a0, a1, a2, layout.creditBeforeDebit);
        if (assigned) {
          const descTokens = work.slice(3);
          const { refFound, desc } = extractRefFromDesc(descTokens, reference);
          return {
            date,
            description: desc,
            reference: refFound,
            debit: assigned.debit,
            credit: assigned.credit,
            balance: assigned.balance,
          };
        }
      }
    }
    if (work.length >= 2) {
      // In leading-amount layouts, a leading '-' or '+' right after date/ref is always a detached sign (never a description hyphen).
      const hasDetachedSign = layout.singleAmountColumn && work.length >= 3 && (work[0] === '-' || work[0] === '+');
      const raw0 = hasDetachedSign ? `${work[0]}${work[1] ?? ''}` : (work[0] ?? '');
      const balTok = hasDetachedSign ? (work[2] ?? '') : (work[1] ?? '');
      const a0 = isLikelyAmountToken(raw0) ? parseBankStatementTextAmount(raw0) : null;
      const a1 = isLikelyAmountToken(balTok) ? parseBankStatementTextAmount(balTok) : null;
      if (a0 !== null && !a0.isZero() && a1 !== null) {
        const descTokens = work.slice(hasDetachedSign ? 3 : 2);
        const { refFound, desc } = extractRefFromDesc(descTokens, reference);
        const hasExplicitSign = raw0.trim().startsWith('-') || raw0.trim().startsWith('+');
        const sides = resolveTwoAmountSides(raw0, a0, a1, prevBalance, desc);
        return {
          date,
          description: desc,
          reference: refFound,
          debit: sides?.debit ?? null,
          credit: sides?.credit ?? null,
          balance: a1,
          ...(!hasExplicitSign
            ? { unresolvedTwoAmount: { amountRaw: raw0, amountVal: a0, signedColumn: false } }
            : {}),
        };
      }
    }
    return null;
  };

  // Helper to try matching trailing amounts: [...Description, Debit, Credit, Balance] or [...Description, Amount, Balance]
  const tryTrailing = (): ParsedLineCandidate | null => {
    // Strip a trailing standalone currency token (e.g. "VND", "đ") so trailing amount positions align cleanly.
    const trimmedWork =
      work.length > 0 && /^(?:VND|VNĐ|USD|EUR|đ|₫)$/i.test(work[work.length - 1] ?? '')
        ? work.slice(0, -1)
        : work;
    const n = trimmedWork.length;
    if (!layout.singleAmountColumn && n >= 3) {
      const t0 = trimmedWork[n - 3] ?? '';
      const t1 = trimmedWork[n - 2] ?? '';
      const t2 = trimmedWork[n - 1] ?? '';
      const a0 = parseCellAmountOrPlaceholder(t0);
      const a1 = parseCellAmountOrPlaceholder(t1);
      const a2 =
        a0 !== null && a1 !== null
          ? parseThreeAmountBalance(t2, t0, t1, a0, a1, prevBalance, false)
          : null;
      if (a0 !== null && a1 !== null && a2 !== null) {
        const assigned = assignThreeAmounts(a0, a1, a2, layout.creditBeforeDebit);
        if (assigned) {
          const descTokens = trimmedWork.slice(0, n - 3);
          const { refFound, desc } = extractRefFromDesc(descTokens, reference);
          return {
            date,
            description: desc,
            reference: refFound,
            debit: assigned.debit,
            credit: assigned.credit,
            balance: assigned.balance,
          };
        }
      }
    }
    if (n >= 2) {
      // Preserve detached '-' / '+' sign in single-amount layouts without relying on top-to-bottom prevBalance
      // (statement order may be newest-first, so chronological balance verification happens in the post-pass).
      const hasDetachedSign =
        layout.singleAmountColumn && n >= 3 && (trimmedWork[n - 3] === '-' || trimmedWork[n - 3] === '+');
      const t0 = hasDetachedSign ? `${trimmedWork[n - 3]}${trimmedWork[n - 2] ?? ''}` : (trimmedWork[n - 2] ?? '');
      const t1 = trimmedWork[n - 1] ?? '';
      const a0 = isLikelyAmountToken(t0) ? parseBankStatementTextAmount(t0) : null;
      const a1 = isLikelyAmountToken(t1) ? parseBankStatementTextAmount(t1) : null;
      if (a0 !== null && !a0.isZero() && a1 !== null) {
        const descTokens = trimmedWork.slice(0, n - (hasDetachedSign ? 3 : 2));
        const { refFound, desc } = extractRefFromDesc(descTokens, reference);
        const hasExplicitSign = t0.trim().startsWith('-') || t0.trim().startsWith('+');
        const sides = resolveTwoAmountSides(t0, a0, a1, prevBalance, desc);
        return {
          date,
          description: desc,
          reference: refFound,
          debit: sides?.debit ?? null,
          credit: sides?.credit ?? null,
          balance: a1,
          ...(!hasExplicitSign
            ? { unresolvedTwoAmount: { amountRaw: t0, amountVal: a0, signedColumn: false } }
            : {}),
        };
      }
    }
    return null;
  };

  if (layout.amountsBeforeDescription) {
    return tryLeading() ?? tryTrailing();
  }
  return tryTrailing() ?? tryLeading();
}

function extractRefFromDesc(
  descTokens: readonly string[],
  existingRef: string,
): { refFound: string; desc: string } {
  if (existingRef) {
    return {
      refFound: existingRef,
      desc: descTokens.join(' ').trim().slice(0, PDF_BANK_STATEMENT_MAX_DESCRIPTION_CHARS),
    };
  }
  if (descTokens.length >= 2) {
    const first = descTokens[0] ?? '';
    if (isReferenceToken(first) && !isLikelyAmountToken(first)) {
      return {
        refFound: first.slice(0, PDF_BANK_STATEMENT_MAX_REFERENCE_CHARS),
        desc: descTokens.slice(1).join(' ').trim().slice(0, PDF_BANK_STATEMENT_MAX_DESCRIPTION_CHARS),
      };
    }
    const last = descTokens[descTokens.length - 1] ?? '';
    if (isReferenceToken(last) && !isLikelyAmountToken(last)) {
      return {
        refFound: last.slice(0, PDF_BANK_STATEMENT_MAX_REFERENCE_CHARS),
        desc: descTokens.slice(0, -1).join(' ').trim().slice(0, PDF_BANK_STATEMENT_MAX_DESCRIPTION_CHARS),
      };
    }
  }
  // Also look for an inline FT/bank reference inside the description without removing it from description text.
  let inlineRef = '';
  for (const tok of descTokens) {
    const cleaned = tok.replace(/^[,;:()]+|[,;:()]+$/g, '');
    if (isReferenceToken(cleaned) && !isLikelyAmountToken(cleaned)) {
      inlineRef = cleaned.slice(0, PDF_BANK_STATEMENT_MAX_REFERENCE_CHARS);
      break;
    }
  }
  return {
    refFound: inlineRef,
    desc: descTokens.join(' ').trim().slice(0, PDF_BANK_STATEMENT_MAX_DESCRIPTION_CHARS),
  };
}

function isReverseChronological(
  rows: readonly PdfBankStatementRow[],
  unresolvedByRowNo?: ReadonlyMap<number, NonNullable<ParsedLineCandidate['unresolvedTwoAmount']>>,
): boolean {
  const first = rows[0];
  const last = rows[rows.length - 1];
  if (!first || !last) return false;
  if (first.date > last.date) return true;
  if (first.date < last.date) return false;
  // Same day: test which direction satisfies running balance. For unresolved 2-amount rows,
  // check whether either +amount or -amount links adjacent balances so unresolved guesses never bias direction.
  let forward = 0;
  let backward = 0;
  for (let i = 1; i < rows.length; i += 1) {
    const a = rows[i - 1];
    const b = rows[i];
    if (!a || !b || a.balance === null || b.balance === null) continue;
    const aBal = new Decimal(a.balance);
    const bBal = new Decimal(b.balance);

    const bUnresolved = unresolvedByRowNo?.get(b.rowNo);
    if (bUnresolved) {
      const amt = bUnresolved.amountVal.abs();
      if (aBal.plus(amt).equals(bBal) || aBal.minus(amt).equals(bBal)) forward += 1;
    } else {
      const bNet = new Decimal(b.credit || '0').minus(b.debit || '0');
      if (aBal.plus(bNet).equals(bBal)) forward += 1;
    }

    const aUnresolved = unresolvedByRowNo?.get(a.rowNo);
    if (aUnresolved) {
      const amt = aUnresolved.amountVal.abs();
      if (bBal.plus(amt).equals(aBal) || bBal.minus(amt).equals(aBal)) backward += 1;
    } else {
      const aNet = new Decimal(a.credit || '0').minus(a.debit || '0');
      if (bBal.plus(aNet).equals(aBal)) backward += 1;
    }
  }
  return backward > forward;
}

/**
 * Verifies running-balance continuity using strict decimal.js arithmetic:
 *   prevBalance + credit - debit === nextBalance
 */
export function verifyPdfBankRunningBalance(
  rows: PdfBankStatementRow[],
  openingBalance: string | null,
  closingBalance: string | null,
): {
  balanceVerified: boolean;
  balanceMismatchCount: number;
  balanceMismatches: PdfBankStatementBalanceMismatch[];
  warnings: string[];
} {
  const warnings: string[] = [];
  const mismatches: PdfBankStatementBalanceMismatch[] = [];
  if (rows.length === 0) {
    return { balanceVerified: false, balanceMismatchCount: 0, balanceMismatches: [], warnings };
  }

  const reverse = isReverseChronological(rows);
  const chronological = reverse ? [...rows].reverse() : rows;

  let checkedTransitions = 0;
  let prevBalance: DecimalValue | null = openingBalance !== null ? new Decimal(openingBalance) : null;

  for (const row of chronological) {
    if (row.balance === null) {
      prevBalance = null;
      continue;
    }
    const actual = new Decimal(row.balance);
    if (prevBalance !== null) {
      checkedTransitions += 1;
      const credit = new Decimal(row.credit || '0');
      const debit = new Decimal(row.debit || '0');
      const expected = prevBalance.plus(credit).minus(debit);
      if (!expected.equals(actual)) {
        row.balanceMismatch = true;
        mismatches.push({
          rowNo: row.rowNo,
          date: row.date,
          expectedBalance: canonicalDecimal(expected),
          actualBalance: canonicalDecimal(actual),
        });
      }
    }
    prevBalance = actual;
  }

  const lastChrono = chronological[chronological.length - 1];
  if (closingBalance !== null && lastChrono && lastChrono.balance !== null) {
    const expectedClosing = new Decimal(closingBalance);
    const lastActual = new Decimal(lastChrono.balance);
    if (!lastActual.equals(expectedClosing)) {
      lastChrono.balanceMismatch = true;
      mismatches.push({
        rowNo: lastChrono.rowNo,
        date: lastChrono.date,
        expectedBalance: canonicalDecimal(expectedClosing),
        actualBalance: canonicalDecimal(lastActual),
      });
      warnings.push(
        `Closing balance mismatch: last row balance ${canonicalDecimal(lastActual)} does not match statement closing balance ${canonicalDecimal(expectedClosing)}`,
      );
    }
  }

  const allHaveBalance = rows.every((r) => r.balance !== null);
  const requiredTransitions = openingBalance !== null ? rows.length : Math.max(1, rows.length - 1);
  const hasFullTransitionCoverage = allHaveBalance && checkedTransitions >= requiredTransitions;

  if (mismatches.length > 0) {
    warnings.push(`Detected ${mismatches.length} running-balance mismatch(es); manual review required before posting`);
  } else if (checkedTransitions === 0) {
    warnings.push('No running-balance transitions available to verify continuity');
  } else if (!hasFullTransitionCoverage) {
    warnings.push('Running-balance continuity could not be verified across all rows');
  }

  return {
    balanceVerified: hasFullTransitionCoverage && mismatches.length === 0,
    balanceMismatchCount: mismatches.length,
    balanceMismatches: mismatches,
    warnings,
  };
}

function startsWithTransactionDate(line: string): boolean {
  const firstTokens = line.trim().split(/[|\t\s]+/).filter(Boolean).slice(0, 3);
  if (firstTokens.length === 0) return false;
  if (parseBankStatementDateToken(firstTokens[0] ?? '') !== null) return true;
  if (/^\d{1,5}$/.test(firstTokens[0] ?? '') && parseBankStatementDateToken(firstTokens[1] ?? '') !== null) return true;
  return false;
}

function hasTransactionDate(line: string, delimitedCols?: DelimitedColumnMap | null): boolean {
  if (startsWithTransactionDate(line)) return true;
  if (delimitedCols && line.includes(delimitedCols.delimiter)) {
    const cells = line.split(delimitedCols.delimiter).map((c) => c.trim());
    const dateCell = cells[delimitedCols.dateCol] ?? '';
    const dateToken = dateCell.split(/\s+/)[0] ?? '';
    if (parseBankStatementDateToken(dateToken) !== null) return true;
  }
  return false;
}

function emptyResult(
  bankCode: PdfBankCode,
  warnings: string[] = [],
  tooMany = false,
  truncated = false,
): PdfBankStatementResult {
  return {
    recognized: false,
    tooMany,
    truncated,
    bankCode,
    accountNumber: null,
    openingBalance: null,
    closingBalance: null,
    balanceVerified: false,
    balanceMismatchCount: 0,
    balanceMismatches: [],
    skippedRowCount: 0,
    rows: [],
    warnings,
  };
}

/**
 * Deterministically parses extracted PDF text of a Vietnamese bank statement (VCB, TCB, ACB, MB, or generic).
 * Enforces bounded input limits, decimal.js money arithmetic, and running-balance continuity verification.
 */
export function parseBankStatementText(
  rawText: string,
  options: { maxRows?: number } = {},
): PdfBankStatementResult {
  const maxRows = Math.min(options.maxRows ?? PDF_BANK_STATEMENT_MAX_ROWS, PDF_BANK_STATEMENT_MAX_ROWS);
  const warnings: string[] = [];

  if (!rawText || rawText.trim().length < 20) {
    return emptyResult('GENERIC', ['PDF text is empty or too short']);
  }

  let truncated = false;
  let boundedText = rawText;
  if (boundedText.length > PDF_BANK_STATEMENT_MAX_TEXT_CHARS) {
    truncated = true;
    boundedText = boundedText.slice(0, PDF_BANK_STATEMENT_MAX_TEXT_CHARS);
    warnings.push(`Input text exceeded ${PDF_BANK_STATEMENT_MAX_TEXT_CHARS} characters and was truncated`);
  }

  const rawLines = boundedText.split(/\r?\n/);
  if (rawLines.length > PDF_BANK_STATEMENT_MAX_LINES) {
    truncated = true;
    warnings.push(`Input exceeded ${PDF_BANK_STATEMENT_MAX_LINES} lines and was truncated`);
  }
  const lines = rawLines
    .slice(0, PDF_BANK_STATEMENT_MAX_LINES)
    .map((line) => line.slice(0, PDF_BANK_STATEMENT_MAX_LINE_CHARS));

  const bankCode = detectPdfBankCode(boundedText);
  const headerLayout = findHeaderLayout(lines);
  const foldedHead = foldAscii(lines.slice(0, 80).join(' '));
  const hasStatementContext = STATEMENT_CONTEXT_KEYWORDS.some((kw) => foldedHead.includes(kw));
  const hasNonStatementMarker = NON_STATEMENT_KEYWORDS.some((kw) => foldedHead.includes(kw));

  // Reject invoices, tax receipts, and non-statement PDFs that lack explicit statement headers/tables.
  if (hasNonStatementMarker && !hasStatementContext) {
    return emptyResult(bankCode, ['Document appears to be an invoice or tax receipt rather than a bank statement'], false, truncated);
  }
  if (!hasStatementContext && !headerLayout) {
    return emptyResult(bankCode, ['No bank statement header or transaction table detected'], false, truncated);
  }

  const startIndex = headerLayout ? headerLayout.headerLineIndex + 1 : 0;
  const accountNumber = extractAccountNumber(lines, headerLayout ? headerLayout.headerLineIndex : 40);
  const openingBalance = extractLabeledBalance(lines, OPENING_LABELS, headerLayout?.delimitedColumns, startIndex);
  const closingBalanceExtracted = extractLabeledBalance(lines, CLOSING_LABELS, headerLayout?.delimitedColumns, startIndex);

  const layoutConfig = {
    creditBeforeDebit: headerLayout?.creditBeforeDebit ?? false,
    amountsBeforeDescription: headerLayout?.amountsBeforeDescription ?? false,
    singleAmountColumn: headerLayout?.singleAmountColumn ?? false,
    bankCode,
  };

  const rows: PdfBankStatementRow[] = [];
  const unresolvedByRowNo = new Map<number, NonNullable<ParsedLineCandidate['unresolvedTwoAmount']>>();
  let prevBalance: DecimalValue | null = openingBalance !== null ? new Decimal(openingBalance) : null;
  let tooMany = false;
  let skippedRowCount = 0;

  for (let i = startIndex; i < lines.length; i += 1) {
    const line = (lines[i] ?? '').trim();
    if (!line) continue;

    // Skip repeated headers or non-dated balance summary/footer lines (never drop dated transactions whose description mentions header or balance phrases).
    const folded = foldAscii(line);
    const hasDate = hasTransactionDate(line, headerLayout?.delimitedColumns);
    if (!hasDate && isTableHeaderLine(folded)) continue;
    if (
      !hasDate &&
      (OPENING_LABELS.some((l) => folded.includes(l)) || CLOSING_LABELS.some((l) => folded.includes(l)))
    ) {
      continue;
    }

    let candidate: ParsedLineCandidate | null = null;
    if (headerLayout?.delimitedColumns && line.includes(headerLayout.delimitedColumns.delimiter)) {
      candidate = parseDelimitedRow(line, headerLayout.delimitedColumns, prevBalance);
    } else if (line.includes('|') && line.split('|').length >= 4) {
      // Unlabeled pipe-delimited fallback: collapse pipes to spaces for positional parser.
      candidate = parseSpaceSeparatedRow(line.replace(/\|/g, ' '), layoutConfig, prevBalance);
    } else {
      candidate = parseSpaceSeparatedRow(line, layoutConfig, prevBalance);
    }

    if (candidate) {
      if (rows.length >= maxRows) {
        tooMany = true;
        warnings.push(`Row count exceeded maximum limit of ${maxRows}`);
        break;
      }
      const row: PdfBankStatementRow = {
        rowNo: i + 1,
        date: candidate.date,
        description: candidate.description.slice(0, PDF_BANK_STATEMENT_MAX_DESCRIPTION_CHARS),
        reference: candidate.reference.slice(0, PDF_BANK_STATEMENT_MAX_REFERENCE_CHARS),
        debit: candidate.debit ? canonicalDecimal(candidate.debit) : '',
        credit: candidate.credit ? canonicalDecimal(candidate.credit) : '',
        balance: candidate.balance ? canonicalDecimal(candidate.balance) : null,
        ...(candidate.counterpartyAccount ? { counterpartyAccount: candidate.counterpartyAccount } : {}),
      };
      rows.push(row);
      if (candidate.unresolvedTwoAmount) {
        unresolvedByRowNo.set(row.rowNo, candidate.unresolvedTwoAmount);
      }
      if (candidate.balance !== null) {
        prevBalance = candidate.balance;
      }
      continue;
    }

    // Never swallow a malformed dated transaction row into the previous row's description,
    // while still ignoring genuine dated opening/closing balance summary rows (zero debit/credit flow).
    if (hasDate) {
      if (
        isDatedBalanceSummaryLine(line, folded, OPENING_LABELS, headerLayout?.delimitedColumns) ||
        isDatedBalanceSummaryLine(line, folded, CLOSING_LABELS, headerLayout?.delimitedColumns)
      ) {
        continue;
      }
      skippedRowCount += 1;
      if (skippedRowCount <= 20) {
        warnings.push(`Skipped malformed transaction row at line ${i + 1}`);
      }
      continue;
    }

    // Append wrapped multi-line description to the previous transaction row.
    const lastRow = rows[rows.length - 1];
    if (lastRow && !hasDate && !isNonContinuationLine(line)) {
      const merged = lastRow.description ? `${lastRow.description} ${line}` : line;
      lastRow.description = merged.slice(0, PDF_BANK_STATEMENT_MAX_DESCRIPTION_CHARS);
    }
  }

  if (tooMany) {
    return {
      recognized: true,
      tooMany: true,
      truncated,
      bankCode,
      accountNumber,
      openingBalance,
      closingBalance: closingBalanceExtracted,
      balanceVerified: false,
      balanceMismatchCount: 0,
      balanceMismatches: [],
      skippedRowCount,
      rows: [],
      warnings,
    };
  }

  if (rows.length === 0) {
    return emptyResult(bankCode, [...warnings, 'No valid bank statement transaction rows parsed'], false, truncated);
  }

  // Resolve direction for 2-amount rows (no explicit +/- sign) in true chronological order so newest-first
  // PDFs compare each row against its older neighbor's balance rather than the newer row above it.
  // Any row whose debit/credit direction still cannot be proven is skipped with a warning rather than guessed.
  const reverse = isReverseChronological(rows, unresolvedByRowNo);
  const droppedAmbiguousRowNos = new Set<number>();
  if (unresolvedByRowNo.size > 0) {
    const chrono = reverse ? [...rows].reverse() : rows;
    let runningPrev: DecimalValue | null = openingBalance !== null ? new Decimal(openingBalance) : null;
    for (const row of chrono) {
      const unresolved = unresolvedByRowNo.get(row.rowNo);
      if (unresolved && row.balance !== null) {
        const bal = new Decimal(row.balance);
        const sides = resolveTwoAmountSides(
          unresolved.amountRaw,
          unresolved.amountVal,
          bal,
          runningPrev,
          row.description,
          unresolved.signedColumn,
        );
        if (sides) {
          row.debit = sides.debit ? canonicalDecimal(sides.debit) : '';
          row.credit = sides.credit ? canonicalDecimal(sides.credit) : '';
        } else {
          droppedAmbiguousRowNos.add(row.rowNo);
          skippedRowCount += 1;
          warnings.push(`Could not determine debit/credit direction for row at line ${row.rowNo}`);
        }
      }
      runningPrev = row.balance !== null ? new Decimal(row.balance) : null;
    }
  }
  const finalRows = droppedAmbiguousRowNos.size > 0 ? rows.filter((r) => !droppedAmbiguousRowNos.has(r.rowNo)) : rows;
  if (finalRows.length === 0) {
    return emptyResult(bankCode, [...warnings, 'No valid bank statement transaction rows parsed'], false, truncated);
  }

  const verification = verifyPdfBankRunningBalance(finalRows, openingBalance, closingBalanceExtracted);
  const lastChronoRow = reverse ? finalRows[0] : finalRows[finalRows.length - 1];
  const closingBalance = closingBalanceExtracted ?? lastChronoRow?.balance ?? null;
  const balanceVerified =
    !truncated &&
    skippedRowCount === 0 &&
    verification.balanceVerified &&
    verification.balanceMismatchCount === 0 &&
    finalRows.every((r) => r.balance !== null);

  return {
    recognized: true,
    tooMany: false,
    truncated,
    bankCode,
    accountNumber,
    openingBalance,
    closingBalance,
    balanceVerified,
    balanceMismatchCount: verification.balanceMismatchCount,
    balanceMismatches: verification.balanceMismatches,
    skippedRowCount,
    rows: finalRows,
    warnings: [...warnings, ...verification.warnings],
  };
}
