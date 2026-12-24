// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese-diacritic-insensitive search, account-class and non-zero filters, exact decimal.js totals,
// and formula-safe RFC-4180 CRLF UTF-8 BOM CSV exports for General Ledger, Trial Balance, and Parties (/$slug/ledger, #12346).
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { classifyAccountClass, type AccountClass, type ChartStyle } from './accounts.ts';
import { sanitizeDownloadFilename } from './save-file.ts';

export const LEDGER_CSV_UTF8_BOM = '\uFEFF';
export const LEDGER_CSV_REVOKE_DELAY_MS = 10_000;

export const TRIAL_BALANCE_CLASS_FILTERS = [
  'all',
  'asset',
  'liability',
  'equity',
  'revenue',
  'expense',
] as const;

export type TrialBalanceClassFilter = (typeof TRIAL_BALANCE_CLASS_FILTERS)[number];

export interface LedgerTrialBalanceRow {
  accountCode: string;
  accountName: string;
  parentCode: string | null;
  level: number;
  openingDebit: string;
  openingCredit: string;
  debit: string;
  credit: string;
  closingDebit: string;
  closingCredit: string;
}

export interface LedgerTrialBalanceTotals {
  openingDebit: string;
  openingCredit: string;
  debit: string;
  credit: string;
  closingDebit: string;
  closingCredit: string;
}

export interface LedgerAccountLine {
  entryId: string;
  entryDate: string;
  reference: string | null;
  description: string;
  reversal: boolean;
  accountCode: string;
  counterAccounts: string[];
  partyName: string | null;
  debit: string;
  credit: string;
  balance: string;
}

export interface LedgerAccountExportData {
  account: { code: string; name: string };
  opening: string;
  debit: string;
  credit: string;
  closing: string;
  lines: readonly LedgerAccountLine[];
}

export interface LedgerPartyRow {
  partyId: string | null;
  partyName: string | null;
  partyTaxCode: string | null;
  opening: string;
  increase: string;
  decrease: string;
  closing: string;
}

export interface LedgerPartyTotals {
  opening: string;
  increase: string;
  decrease: string;
  closing: string;
}

export interface TrialBalanceFilters {
  query?: string | undefined;
  accountClass?: TrialBalanceClassFilter | undefined;
  hideZero?: boolean | undefined;
  style?: ChartStyle | undefined;
}

export interface TrialBalanceCsvLabels {
  headers: {
    code: string;
    name: string;
    level: string;
    openingDebit: string;
    openingCredit: string;
    debit: string;
    credit: string;
    closingDebit: string;
    closingCredit: string;
    currency: string;
  };
  total: string;
}

export interface AccountLedgerCsvLabels {
  headers: {
    date: string;
    reference: string;
    description: string;
    account: string;
    counter: string;
    party: string;
    debit: string;
    credit: string;
    balance: string;
    reversal: string;
    currency: string;
  };
  openingRow: string;
  turnoverRow: string;
  closingRow: string;
  reversalYes: string;
  partialNotice?: string | undefined;
}

export interface PartiesCsvLabels {
  headers: {
    type: string;
    account: string;
    taxCode: string;
    party: string;
    opening: string;
    increase: string;
    decrease: string;
    closing: string;
    currency: string;
  };
  receivableType: string;
  payableType: string;
  noParty: string;
}

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r]/;
// Leading ASCII whitespace, C0/C1 controls, or Unicode format/invisible chars spreadsheets may strip before evaluating a formula.
const LEADING_FORMULA_MASK_RE =
  /^[\s\p{Cc}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0]+/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;
// Strict canonical signed decimal string (optional leading '-', no leading '+', no scientific notation or formula operators).
const CANONICAL_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
// Base-10 decimal syntax only (rejects hex/binary/octal/scientific inputs).
const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const NEGATIVE_ZERO_RE = /^-0+(?:\.0+)?$/;
const CSV_NEEDS_QUOTING_RE = /[",;\t\r\n]/;
const VN_ROOT_CODE_RE = /^[1-9]\d{2}$/;
const GLOBAL_SEED_CODE_RE = /^[1-8]\d{2}0$/;
const SAFE_PERIOD_RE = /^(?:20\d{2}(?:-(?:0[1-9]|1[0-2])|-Q[1-4])?)$/;

export const ZERO_TRIAL_BALANCE_TOTALS: LedgerTrialBalanceTotals = {
  openingDebit: '0',
  openingCredit: '0',
  debit: '0',
  credit: '0',
  closingDebit: '0',
  closingCredit: '0',
};

export const ZERO_PARTY_TOTALS: LedgerPartyTotals = {
  opening: '0',
  increase: '0',
  decrease: '0',
  closing: '0',
};

/**
 * Normalizes Vietnamese and Latin text for diacritic-insensitive substring search:
 * decomposes NFD combining marks, maps d/D with stroke (đ/Đ) to d, lowercases,
 * and collapses whitespace.
 */
export function normalizeLedgerSearchText(raw: string): string {
  return raw
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function parseSearchTokens(query: string | undefined): string[] {
  const normalized = normalizeLedgerSearchText(query ?? '');
  return normalized ? normalized.split(' ') : [];
}

function parseFiniteDecimal(raw: string | null | undefined): DecimalValue | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || !STRICT_DECIMAL_RE.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    return dec.isFinite() ? dec : null;
  } catch {
    return null;
  }
}

function normalizeCanonicalDecimal(raw: string): string {
  if (NEGATIVE_ZERO_RE.test(raw)) return '0';
  if (!raw.includes('.')) return raw;
  const stripped = raw.replace(/\.?0+$/, '');
  return stripped === '-0' || stripped === '' ? '0' : stripped;
}

function toCanonicalDecimalString(dec: DecimalValue): string {
  if (dec.isZero()) return '0';
  return normalizeCanonicalDecimal(dec.toFixed());
}

/**
 * Returns true when a decimal string parses to exact zero via decimal.js (never JS floats).
 */
export function isZeroDecimal(raw: string | null | undefined): boolean {
  const dec = parseFiniteDecimal(raw);
  return dec !== null && dec.isZero();
}

/**
 * Returns true when a Trial Balance row has zero closing balance on both debit and credit sides.
 */
export function isTrialBalanceRowZeroClosing(
  row: Pick<LedgerTrialBalanceRow, 'closingDebit' | 'closingCredit'>,
): boolean {
  return isZeroDecimal(row.closingDebit) && isZeroDecimal(row.closingCredit);
}

function numericCodeBase(rawCode: string): string {
  const trimmed = rawCode.trim();
  const dot = trimmed.indexOf('.');
  return dot >= 0 ? trimmed.slice(0, dot) : trimmed;
}

/**
 * Infers whether Trial Balance rows belong to Vietnam 3-digit COA (TT133/TT99) or Global 4-digit COA
 * (US GAAP / UK GAAP / IFRS for SMEs), using `fallbackStyle` when rows are empty or ambiguous.
 */
export function detectLedgerChartStyle(
  rows: readonly Pick<LedgerTrialBalanceRow, 'accountCode' | 'parentCode' | 'level'>[],
  fallbackStyle: ChartStyle = 'vn',
): ChartStyle {
  let hasGlobalRoot = false;
  for (const row of rows) {
    const code = numericCodeBase(row.accountCode);
    const parent = row.parentCode ? numericCodeBase(row.parentCode) : '';
    if (VN_ROOT_CODE_RE.test(code) || (parent !== '' && VN_ROOT_CODE_RE.test(parent))) {
      return 'vn';
    }
    if (row.level === 0 && GLOBAL_SEED_CODE_RE.test(code)) {
      hasGlobalRoot = true;
    }
  }
  return hasGlobalRoot ? 'global' : fallbackStyle;
}

/**
 * Classifies a Trial Balance row into its top-level accounting class across both Vietnam and Global COA.
 */
export function classifyTrialBalanceAccountClass(
  row: Pick<LedgerTrialBalanceRow, 'accountCode' | 'parentCode'>,
  style: ChartStyle,
): AccountClass {
  return classifyAccountClass(
    {
      code: row.accountCode,
      rootCode: row.parentCode ?? row.accountCode,
      parentCode: row.parentCode,
    },
    style,
  );
}

function matchesTrialBalanceTokens(
  row: Pick<LedgerTrialBalanceRow, 'accountCode' | 'accountName'>,
  tokens: readonly string[],
): boolean {
  if (tokens.length === 0) return true;
  const haystack = normalizeLedgerSearchText(`${row.accountCode} ${row.accountName}`);
  return tokens.every((token) => haystack.includes(token));
}

/**
 * Collects ancestor account codes that must stay visible when `hideZero` is enabled because
 * at least one matching descendant has a non-zero closing balance (prevents un-netted subtotal inflation
 * when offsetting sub-accounts sum to a zero-closing parent).
 */
function retainedZeroParentCodes<T extends LedgerTrialBalanceRow>(
  matchedRows: readonly T[],
  allRows: readonly T[],
): Set<string> {
  const parentByCode = new Map<string, string | null>();
  for (const row of allRows) {
    parentByCode.set(row.accountCode, row.parentCode);
  }
  const matchedCodes = new Set(matchedRows.map((row) => row.accountCode));
  const keep = new Set<string>();
  for (const row of matchedRows) {
    if (isTrialBalanceRowZeroClosing(row)) continue;
    const seen = new Set<string>([row.accountCode]);
    let parent = row.parentCode;
    while (parent !== null && !seen.has(parent)) {
      if (matchedCodes.has(parent)) keep.add(parent);
      seen.add(parent);
      parent = parentByCode.get(parent) ?? null;
    }
  }
  return keep;
}

/**
 * Filters Trial Balance rows by diacritic-insensitive account code/name search,
 * account-class filter, and optional hide-zero-closing-balance toggle.
 * When `hideZero` is true, a zero-closing parent stays visible if any matching descendant
 * has a non-zero closing balance so parent-netted totals remain accurate.
 */
export function filterTrialBalanceRows<T extends LedgerTrialBalanceRow>(
  rows: readonly T[],
  filters: TrialBalanceFilters = {},
): T[] {
  const style = filters.style ?? detectLedgerChartStyle(rows);
  const accountClass = filters.accountClass ?? 'all';
  const hideZero = filters.hideZero ?? false;
  const tokens = parseSearchTokens(filters.query);

  const matched = rows.filter((row) => {
    if (accountClass !== 'all' && classifyTrialBalanceAccountClass(row, style) !== accountClass) return false;
    return matchesTrialBalanceTokens(row, tokens);
  });

  if (!hideZero) return matched;
  const keepParents = retainedZeroParentCodes(matched, rows);
  return matched.filter((row) => !isTrialBalanceRowZeroClosing(row) || keepParents.has(row.accountCode));
}

/**
 * Computes per-class pill counts in a single pass consistent with `filterTrialBalanceRows`.
 */
export function countTrialBalanceByClass(
  rows: readonly LedgerTrialBalanceRow[],
  options: Omit<TrialBalanceFilters, 'accountClass'> = {},
): Record<TrialBalanceClassFilter, number> {
  const style = options.style ?? detectLedgerChartStyle(rows);
  const hideZero = options.hideZero ?? false;
  const tokens = parseSearchTokens(options.query);
  const counts: Record<TrialBalanceClassFilter, number> = {
    all: 0,
    asset: 0,
    liability: 0,
    equity: 0,
    revenue: 0,
    expense: 0,
  };

  const matched = rows.filter((row) => matchesTrialBalanceTokens(row, tokens));
  const keepParents = hideZero ? retainedZeroParentCodes(matched, rows) : null;

  for (const row of matched) {
    if (hideZero && isTrialBalanceRowZeroClosing(row) && !keepParents?.has(row.accountCode)) continue;
    counts.all += 1;
    const cls = classifyTrialBalanceAccountClass(row, style);
    if (cls !== 'other') {
      counts[cls] += 1;
    }
  }
  return counts;
}

/**
 * Sums filtered Trial Balance rows via decimal.js without double-counting sub-accounts whose parent
 * (or ancestor) is already present in `visibleRows`.
 */
export function summarizeTrialBalanceTotals(
  visibleRows: readonly LedgerTrialBalanceRow[],
  allRows: readonly LedgerTrialBalanceRow[] = visibleRows,
): LedgerTrialBalanceTotals {
  const visibleCodes = new Set(visibleRows.map((row) => row.accountCode));
  const parentByCode = new Map<string, string | null>();
  for (const row of allRows) {
    parentByCode.set(row.accountCode, row.parentCode);
  }
  for (const row of visibleRows) {
    if (!parentByCode.has(row.accountCode)) {
      parentByCode.set(row.accountCode, row.parentCode);
    }
  }

  const hasVisibleAncestor = (row: LedgerTrialBalanceRow): boolean => {
    const seen = new Set<string>([row.accountCode]);
    let parent = row.parentCode;
    while (parent !== null && !seen.has(parent)) {
      if (visibleCodes.has(parent)) return true;
      seen.add(parent);
      parent = parentByCode.get(parent) ?? null;
    }
    return false;
  };

  let openingDebit = new Decimal(0);
  let openingCredit = new Decimal(0);
  let debit = new Decimal(0);
  let credit = new Decimal(0);
  let closingDebit = new Decimal(0);
  let closingCredit = new Decimal(0);

  for (const row of visibleRows) {
    if (hasVisibleAncestor(row)) continue;
    openingDebit = openingDebit.plus(parseFiniteDecimal(row.openingDebit) ?? 0);
    openingCredit = openingCredit.plus(parseFiniteDecimal(row.openingCredit) ?? 0);
    debit = debit.plus(parseFiniteDecimal(row.debit) ?? 0);
    credit = credit.plus(parseFiniteDecimal(row.credit) ?? 0);
    closingDebit = closingDebit.plus(parseFiniteDecimal(row.closingDebit) ?? 0);
    closingCredit = closingCredit.plus(parseFiniteDecimal(row.closingCredit) ?? 0);
  }

  return {
    openingDebit: toCanonicalDecimalString(openingDebit),
    openingCredit: toCanonicalDecimalString(openingCredit),
    debit: toCanonicalDecimalString(debit),
    credit: toCanonicalDecimalString(credit),
    closingDebit: toCanonicalDecimalString(closingDebit),
    closingCredit: toCanonicalDecimalString(closingCredit),
  };
}

/**
 * Filters AR/AP party rows by diacritic-insensitive search across party name and tax code.
 */
export function filterPartyRows<T extends LedgerPartyRow>(
  rows: readonly T[],
  query?: string,
  noPartyLabel = '',
): T[] {
  const tokens = parseSearchTokens(query);
  if (tokens.length === 0) return [...rows];

  return rows.filter((row) => {
    const displayName = row.partyId === null ? noPartyLabel : (row.partyName ?? '');
    const haystack = normalizeLedgerSearchText(`${displayName} ${row.partyTaxCode ?? ''}`);
    return tokens.every((token) => haystack.includes(token));
  });
}

/**
 * Sums AR/AP party rows using exact decimal.js arithmetic.
 */
export function summarizePartyTotals(rows: readonly LedgerPartyRow[]): LedgerPartyTotals {
  let opening = new Decimal(0);
  let increase = new Decimal(0);
  let decrease = new Decimal(0);
  let closing = new Decimal(0);

  for (const row of rows) {
    opening = opening.plus(parseFiniteDecimal(row.opening) ?? 0);
    increase = increase.plus(parseFiniteDecimal(row.increase) ?? 0);
    decrease = decrease.plus(parseFiniteDecimal(row.decrease) ?? 0);
    closing = closing.plus(parseFiniteDecimal(row.closing) ?? 0);
  }

  return {
    opening: toCanonicalDecimalString(opening),
    increase: toCanonicalDecimalString(increase),
    decrease: toCanonicalDecimalString(decrease),
    closing: toCanonicalDecimalString(closing),
  };
}

/**
 * Neutralizes spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`)
 * both raw and after leading ASCII whitespace, control chars, or invisible Unicode format/filler chars.
 */
export function neutralizeLedgerCsvFormula(raw: string): string {
  if (raw.length === 0) return '';
  const unmasked = raw.replace(LEADING_FORMULA_MASK_RE, '');
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.trimStart()) ||
    FORMULA_INJECTION_PREFIX_RE.test(unmasked)
  ) {
    return `'${raw}`;
  }
  return raw;
}

/**
 * Neutralizes spreadsheet formula triggers and quotes per RFC 4180 (including semicolon/tab delimiter safety).
 */
export function escapeLedgerCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeLedgerCsvFormula(raw ?? '');
  if (CSV_NEEDS_QUOTING_RE.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

/**
 * Formats a monetary amount as a canonical decimal.js string (zero JS float math),
 * normalizing negative zero and neutralizing malformed or formula-like payloads.
 */
export function formatLedgerCsvDecimalCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (CANONICAL_DECIMAL_RE.test(trimmed)) {
    return normalizeCanonicalDecimal(trimmed);
  }
  const unmasked = raw.replace(LEADING_FORMULA_MASK_RE, '');
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(trimmed) ||
    FORMULA_INJECTION_PREFIX_RE.test(unmasked)
  ) {
    return escapeLedgerCsvCell(raw);
  }
  if (!STRICT_DECIMAL_RE.test(trimmed)) {
    return escapeLedgerCsvCell(raw);
  }
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite() || Math.abs(dec.e) > 30) return escapeLedgerCsvCell(raw);
    const canonical = toCanonicalDecimalString(dec);
    return CANONICAL_DECIMAL_RE.test(canonical) ? canonical : escapeLedgerCsvCell(raw);
  } catch {
    return escapeLedgerCsvCell(raw);
  }
}

function normalizeCurrency(currency: string): string {
  return currency.trim().toUpperCase() || 'VND';
}

/**
 * Builds a raw UTF-8 BOM RFC-4180 CRLF CSV of the filtered Trial Balance rows plus total row.
 */
export function buildTrialBalanceCsv(
  rows: readonly LedgerTrialBalanceRow[],
  totals: LedgerTrialBalanceTotals,
  currency: string,
  labels: TrialBalanceCsvLabels,
): string {
  const normalizedCurrency = normalizeCurrency(currency);
  const headerCells = [
    labels.headers.code,
    labels.headers.name,
    labels.headers.level,
    labels.headers.openingDebit,
    labels.headers.openingCredit,
    labels.headers.debit,
    labels.headers.credit,
    labels.headers.closingDebit,
    labels.headers.closingCredit,
    labels.headers.currency,
  ];
  const lines: string[] = [headerCells.map(escapeLedgerCsvCell).join(',')];

  for (const row of rows) {
    lines.push(
      [
        escapeLedgerCsvCell(row.accountCode),
        escapeLedgerCsvCell(row.accountName),
        Number.isInteger(row.level) && row.level >= 0 ? String(row.level) : '0',
        formatLedgerCsvDecimalCell(row.openingDebit),
        formatLedgerCsvDecimalCell(row.openingCredit),
        formatLedgerCsvDecimalCell(row.debit),
        formatLedgerCsvDecimalCell(row.credit),
        formatLedgerCsvDecimalCell(row.closingDebit),
        formatLedgerCsvDecimalCell(row.closingCredit),
        escapeLedgerCsvCell(normalizedCurrency),
      ].join(','),
    );
  }

  lines.push(
    [
      '',
      escapeLedgerCsvCell(labels.total),
      '',
      formatLedgerCsvDecimalCell(totals.openingDebit),
      formatLedgerCsvDecimalCell(totals.openingCredit),
      formatLedgerCsvDecimalCell(totals.debit),
      formatLedgerCsvDecimalCell(totals.credit),
      formatLedgerCsvDecimalCell(totals.closingDebit),
      formatLedgerCsvDecimalCell(totals.closingCredit),
      escapeLedgerCsvCell(normalizedCurrency),
    ].join(','),
  );

  return `${LEDGER_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

/**
 * Builds a raw UTF-8 BOM RFC-4180 CRLF CSV of one account's General Ledger lines
 * (including opening balance, posted lines, period total, and closing balance).
 */
export function buildAccountLedgerCsv(
  ledger: LedgerAccountExportData,
  currency: string,
  labels: AccountLedgerCsvLabels,
): string {
  const normalizedCurrency = normalizeCurrency(currency);
  const headerCells = [
    labels.headers.date,
    labels.headers.reference,
    labels.headers.description,
    labels.headers.account,
    labels.headers.counter,
    labels.headers.party,
    labels.headers.debit,
    labels.headers.credit,
    labels.headers.balance,
    labels.headers.reversal,
    labels.headers.currency,
  ];
  const lines: string[] = [headerCells.map(escapeLedgerCsvCell).join(',')];

  // Opening balance row
  lines.push(
    [
      '',
      '',
      escapeLedgerCsvCell(labels.openingRow),
      escapeLedgerCsvCell(ledger.account.code),
      '',
      '',
      '',
      '',
      formatLedgerCsvDecimalCell(ledger.opening),
      '',
      escapeLedgerCsvCell(normalizedCurrency),
    ].join(','),
  );

  for (const line of ledger.lines) {
    lines.push(
      [
        escapeLedgerCsvCell(line.entryDate),
        escapeLedgerCsvCell(line.reference ?? ''),
        escapeLedgerCsvCell(line.description),
        escapeLedgerCsvCell(line.accountCode),
        escapeLedgerCsvCell(line.counterAccounts.join(', ')),
        escapeLedgerCsvCell(line.partyName ?? ''),
        isZeroDecimal(line.debit) ? '' : formatLedgerCsvDecimalCell(line.debit),
        isZeroDecimal(line.credit) ? '' : formatLedgerCsvDecimalCell(line.credit),
        formatLedgerCsvDecimalCell(line.balance),
        escapeLedgerCsvCell(line.reversal ? labels.reversalYes : ''),
        escapeLedgerCsvCell(normalizedCurrency),
      ].join(','),
    );
  }

  if (labels.partialNotice) {
    lines.push(
      [
        '',
        '',
        escapeLedgerCsvCell(labels.partialNotice),
        escapeLedgerCsvCell(ledger.account.code),
        '',
        '',
        '',
        '',
        '',
        '',
        escapeLedgerCsvCell(normalizedCurrency),
      ].join(','),
    );
  }

  // Period turnover row
  lines.push(
    [
      '',
      '',
      escapeLedgerCsvCell(labels.turnoverRow),
      escapeLedgerCsvCell(ledger.account.code),
      '',
      '',
      formatLedgerCsvDecimalCell(ledger.debit),
      formatLedgerCsvDecimalCell(ledger.credit),
      '',
      '',
      escapeLedgerCsvCell(normalizedCurrency),
    ].join(','),
  );

  // Closing balance row
  lines.push(
    [
      '',
      '',
      escapeLedgerCsvCell(labels.closingRow),
      escapeLedgerCsvCell(ledger.account.code),
      '',
      '',
      '',
      '',
      formatLedgerCsvDecimalCell(ledger.closing),
      '',
      escapeLedgerCsvCell(normalizedCurrency),
    ].join(','),
  );

  return `${LEDGER_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export interface PartiesCsvSection {
  side: 'receivable' | 'payable';
  accountCode: string;
  rows: readonly LedgerPartyRow[];
}

/**
 * Builds a raw UTF-8 BOM RFC-4180 CRLF CSV of the filtered Receivables and Payables party balances.
 */
export function buildPartiesCsv(
  sections: readonly PartiesCsvSection[],
  currency: string,
  labels: PartiesCsvLabels,
): string {
  const normalizedCurrency = normalizeCurrency(currency);
  const headerCells = [
    labels.headers.type,
    labels.headers.account,
    labels.headers.taxCode,
    labels.headers.party,
    labels.headers.opening,
    labels.headers.increase,
    labels.headers.decrease,
    labels.headers.closing,
    labels.headers.currency,
  ];
  const lines: string[] = [headerCells.map(escapeLedgerCsvCell).join(',')];

  for (const section of sections) {
    const typeLabel = section.side === 'receivable' ? labels.receivableType : labels.payableType;
    for (const row of section.rows) {
      lines.push(
        [
          escapeLedgerCsvCell(typeLabel),
          escapeLedgerCsvCell(section.accountCode),
          escapeLedgerCsvCell(row.partyTaxCode ?? ''),
          escapeLedgerCsvCell(row.partyId === null ? labels.noParty : (row.partyName ?? '')),
          formatLedgerCsvDecimalCell(row.opening),
          formatLedgerCsvDecimalCell(row.increase),
          formatLedgerCsvDecimalCell(row.decrease),
          formatLedgerCsvDecimalCell(row.closing),
          escapeLedgerCsvCell(normalizedCurrency),
        ].join(','),
      );
    }
  }

  return `${LEDGER_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function sanitizeLedgerCsvSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength = 48,
): string {
  const withoutInvisible = (raw ?? '').replace(INVISIBLE_FILENAME_CHARS_RE, '');
  const cleaned = normalizeLedgerSearchText(withoutInvisible)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function sanitizeLedgerCsvFilename(
  rawFilename: string,
  fallbackBase = 'ledger',
): string {
  const stripped = rawFilename.trim().replace(/\.csv[\s\p{Cc}\p{Cf}]*$/iu, '');
  const base = sanitizeLedgerCsvSegment(stripped, fallbackBase, 120);
  return sanitizeDownloadFilename(`${base}.csv`);
}

function safePeriodSegment(period?: string): string {
  if (!period) return '';
  return SAFE_PERIOD_RE.test(period) ? period.toLowerCase() : sanitizeLedgerCsvSegment(period, '', 16);
}

export function trialBalanceCsvFilename(options: {
  orgSlug?: string | undefined;
  period?: string | undefined;
  accountClass?: TrialBalanceClassFilter | undefined;
  hideZero?: boolean | undefined;
}): string {
  const parts = [
    options.orgSlug ? sanitizeLedgerCsvSegment(options.orgSlug, '') : '',
    'trial-balance',
    safePeriodSegment(options.period),
    options.accountClass && options.accountClass !== 'all' ? sanitizeLedgerCsvSegment(options.accountClass, '', 16) : '',
    options.hideZero ? 'non-zero' : '',
  ].filter((part) => part.length > 0);
  return sanitizeLedgerCsvFilename(`${parts.join('-')}.csv`, 'trial-balance');
}

export function accountLedgerCsvFilename(options: {
  orgSlug?: string | undefined;
  period?: string | undefined;
  accountCode?: string | undefined;
  partial?: boolean | undefined;
}): string {
  const parts = [
    options.orgSlug ? sanitizeLedgerCsvSegment(options.orgSlug, '') : '',
    'general-ledger',
    options.accountCode ? sanitizeLedgerCsvSegment(options.accountCode, 'account', 24) : '',
    safePeriodSegment(options.period),
    options.partial ? 'partial' : '',
  ].filter((part) => part.length > 0);
  return sanitizeLedgerCsvFilename(`${parts.join('-')}.csv`, 'general-ledger');
}

export function partiesCsvFilename(options: {
  orgSlug?: string | undefined;
  period?: string | undefined;
}): string {
  const parts = [
    options.orgSlug ? sanitizeLedgerCsvSegment(options.orgSlug, '') : '',
    'parties-ledger',
    safePeriodSegment(options.period),
  ].filter((part) => part.length > 0);
  return sanitizeLedgerCsvFilename(`${parts.join('-')}.csv`, 'parties-ledger');
}

function revokeObjectUrlSafely(url: string): void {
  if (typeof URL !== 'undefined' && URL !== null && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Best-effort cleanup.
    }
  }
}

/**
 * Triggers a browser CSV download with a sanitized filename and deferred URL.revokeObjectURL cleanup.
 */
export function downloadLedgerCsv(filename: string, csvContent: string): boolean {
  if (
    typeof document === 'undefined' ||
    document === null ||
    typeof document.createElement !== 'function' ||
    !document.body ||
    typeof document.body.appendChild !== 'function' ||
    typeof URL === 'undefined' ||
    URL === null ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return false;
  }

  const safeFilename = sanitizeLedgerCsvFilename(filename);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let anchor: HTMLAnchorElement | null = null;
  let clicked = false;
  let revokeScheduled = false;

  try {
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = safeFilename;
    anchor.rel = 'noopener noreferrer';
    if (anchor.style && typeof anchor.style === 'object') {
      anchor.style.display = 'none';
    }
    document.body.appendChild(anchor);
    anchor.click();
    clicked = true;
    return true;
  } finally {
    try {
      if (anchor && typeof anchor.remove === 'function') {
        anchor.remove();
      } else if (anchor?.parentNode && typeof anchor.parentNode.removeChild === 'function') {
        anchor.parentNode.removeChild(anchor);
      }
    } catch {
      // Best-effort DOM cleanup so click errors are not masked.
    }
    if (clicked) {
      try {
        if (typeof setTimeout === 'function') {
          setTimeout(() => {
            revokeObjectUrlSafely(url);
          }, LEDGER_CSV_REVOKE_DELAY_MS);
          revokeScheduled = true;
        }
      } catch {
        // Fall through to immediate revoke below.
      }
    }
    if (!revokeScheduled) {
      revokeObjectUrlSafely(url);
    }
  }
}
