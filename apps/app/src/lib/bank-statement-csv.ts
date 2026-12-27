// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese-diacritic-insensitive multi-token search, cash-flow direction & status filters,
// exact decimal.js inflow/outflow/net/open KPI totals, and formula-safe RFC 4180 CRLF UTF-8 BOM
// CSV export for the Bank Reconciliation Workbench (/$slug/bank).
import type { BankLine, ConfidenceTier } from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import type { ConfidenceFilter } from './review.ts';
import { sanitizeDownloadFilename } from './save-file.ts';

export const BANK_STATEMENT_CSV_UTF8_BOM = '\uFEFF';
export const BANK_STATEMENT_CSV_REVOKE_DELAY_MS = 10_000;
export const BANK_STATEMENT_SEARCH_MAX_LENGTH = 200;

export const BANK_STATEMENT_DIRECTION_FILTERS = ['all', 'inflow', 'outflow'] as const;
export type BankStatementDirectionFilter = (typeof BANK_STATEMENT_DIRECTION_FILTERS)[number];

export type BankStatementDirection = 'inflow' | 'outflow' | 'zero';

export const BANK_STATEMENT_STATUS_FILTERS = ['all', 'open', 'matched'] as const;
export type BankStatementStatusFilter = (typeof BANK_STATEMENT_STATUS_FILTERS)[number];

export interface BankStatementFilters {
  query?: string | undefined;
  direction?: BankStatementDirectionFilter | undefined;
  status?: BankStatementStatusFilter | undefined;
  counterpartiesByLine?: ReadonlyMap<string, readonly string[]> | undefined;
}

export interface BankStatementTotals {
  visibleCount: number;
  inflowCount: number;
  outflowCount: number;
  inflow: string;
  outflow: string;
  net: string;
  openCount: number;
  openNet: string;
  matchedCount: number;
}

export interface BankStatementCsvLabels {
  headers: {
    date: string;
    description: string;
    reference: string;
    direction: string;
    amount: string;
    balance: string;
    status: string;
    confidenceTier: string;
    voucherCode: string;
  };
  direction: {
    inflow: string;
    outflow: string;
    zero: string;
  };
  status: {
    open: string;
    proposed: string;
    matched: string;
  };
  confidence: Readonly<Record<ConfidenceTier, string>>;
}

export interface BuildBankStatementCsvInput {
  lines: readonly BankLine[];
  labels: BankStatementCsvLabels;
  resolveConfidenceTier?: ((line: BankLine) => ConfidenceTier | null) | undefined;
}

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r]/;
// Strip standard whitespace plus C0/C1 controls and invisible Unicode format/filler characters
// before testing for spreadsheet formula triggers (=, +, -, @, \t, \r).
const LEADING_FORMULA_MASK_RE =
  /^[\s\p{Cc}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/u;
const LEADING_UNSAFE_DECIMAL_MASK_RE =
  /^[\t\r\n\p{Cc}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;
const SAFE_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const CANONICAL_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const NEGATIVE_ZERO_RE = /^-0+(?:\.0+)?$/;
const SAFE_PERIOD_RE = /^\d{4}-\d{2}$/;
const GROUPED_NUMBER_TOKEN_RE = /^-?\d{1,3}(?:[,.]\d{3})+(?:[.,]\d+)?$/;
const UNGROUPED_COMMA_DECIMAL_RE = /^-?\d+,\d+$/;

function parseFiniteDecimal(raw: string | null | undefined): DecimalValue | null {
  if (raw === null || raw === undefined) return null;
  if (LEADING_UNSAFE_DECIMAL_MASK_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || !SAFE_SIGNED_DECIMAL_RE.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite() || Math.abs(dec.e) > 30) return null;
    return dec;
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

function canonicalDecimalString(dec: DecimalValue): string {
  if (dec.isZero()) return '0';
  return normalizeCanonicalDecimal(dec.toFixed());
}

/**
 * Normalizes Vietnamese and Latin text for diacritic-insensitive substring search:
 * decomposes NFD combining marks, maps d/D with stroke to d, lowercases,
 * and collapses whitespace.
 */
export function normalizeBankStatementSearchText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Caps raw search input to BANK_STATEMENT_SEARCH_MAX_LENGTH characters before normalization
 * so oversized pasted strings cannot slow down client-side filtering.
 */
export function normalizeBankStatementSearchQuery(raw: string): string {
  return normalizeBankStatementSearchText(raw.slice(0, BANK_STATEMENT_SEARCH_MAX_LENGTH));
}

/**
 * Classifies a statement line amount into inflow (> 0), outflow (< 0), or zero via decimal.js.
 */
export function classifyBankStatementDirection(amount: string): BankStatementDirection {
  const dec = parseFiniteDecimal(amount);
  if (!dec || dec.isZero()) return 'zero';
  return dec.gt(0) ? 'inflow' : 'outflow';
}

function normalizeNumericSearchToken(token: string): string {
  if (!GROUPED_NUMBER_TOKEN_RE.test(token)) {
    return UNGROUPED_COMMA_DECIMAL_RE.test(token) ? token.replace(',', '.') : token;
  }
  // Convert 1,500,000.50 -> 1500000.50 or 1.500.000 -> 1500000 for amount matching.
  const hasComma = token.includes(',');
  const hasDot = token.includes('.');
  if (hasComma && hasDot) {
    return token.lastIndexOf('.') > token.lastIndexOf(',')
      ? token.replaceAll(',', '')
      : token.replaceAll('.', '').replace(',', '.');
  }
  if (hasComma) {
    return /,\d{3}(?:,\d{3})*$/.test(token) ? token.replaceAll(',', '') : token.replace(',', '.');
  }
  return /\.\d{3}(?:\.\d{3})*$/.test(token) ? token.replaceAll('.', '') : token;
}

/**
 * Filters bank statement lines by reconciliation status (all/open/matched),
 * cash-flow direction (all/inflow/outflow), and Vietnamese-diacritic-insensitive
 * multi-token search across description, reference, counterparty, amount, and linked voucher code.
 */
export function filterBankStatementLines<T extends BankLine>(
  lines: readonly T[],
  filters: BankStatementFilters = {},
): T[] {
  const status = filters.status ?? 'all';
  const direction = filters.direction ?? 'all';
  const normalizedQuery = normalizeBankStatementSearchQuery(filters.query ?? '');
  const tokens = normalizedQuery ? normalizedQuery.split(' ') : [];

  if (status === 'all' && direction === 'all' && tokens.length === 0) {
    return [...lines];
  }

  return lines.filter((line) => {
    if (status === 'open' && line.state.status === 'matched') return false;
    if (status === 'matched' && line.state.status !== 'matched') return false;

    if (direction !== 'all') {
      const lineDir = classifyBankStatementDirection(line.amount);
      if (lineDir !== direction) return false;
    }

    if (tokens.length === 0) return true;

    const counterparties = filters.counterpartiesByLine?.get(line.id) ?? [];
    const parsedAmount = parseFiniteDecimal(line.amount);
    const canonicalUnsigned = parsedAmount ? canonicalDecimalString(parsedAmount.abs()) : '';
    const canonicalSigned = parsedAmount ? canonicalDecimalString(parsedAmount) : '';
    const voucherCode = line.state.status === 'matched' ? line.state.code : '';

    const haystack = normalizeBankStatementSearchText(
      [
        line.description,
        line.reference,
        ...counterparties,
        line.amount,
        canonicalUnsigned,
        canonicalSigned,
        voucherCode,
      ]
        .filter((part): part is string => typeof part === 'string' && part.length > 0)
        .join(' '),
    );

    return tokens.every((token) => {
      if (haystack.includes(token)) return true;
      const numericToken = normalizeNumericSearchToken(token);
      return numericToken !== token && haystack.includes(numericToken);
    });
  });
}

/**
 * Computes exact decimal.js KPI totals over visible statement lines (zero JS floats):
 * Visible Count, Total Inflow, Total Outflow, Net Movement, and Open/Unmatched count & net.
 */
export function summarizeBankStatementTotals(lines: readonly BankLine[]): BankStatementTotals {
  let inflowCount = 0;
  let outflowCount = 0;
  let openCount = 0;
  let matchedCount = 0;
  let inflow = new Decimal(0);
  let outflow = new Decimal(0);
  let openNet = new Decimal(0);

  for (const line of lines) {
    const dec = parseFiniteDecimal(line.amount);
    if (dec) {
      if (dec.gt(0)) {
        inflowCount += 1;
        inflow = inflow.plus(dec);
      } else if (dec.lt(0)) {
        outflowCount += 1;
        outflow = outflow.plus(dec.abs());
      }
    }

    if (line.state.status === 'matched') {
      matchedCount += 1;
    } else {
      openCount += 1;
      if (dec) {
        openNet = openNet.plus(dec);
      }
    }
  }

  const net = inflow.minus(outflow);
  return {
    visibleCount: lines.length,
    inflowCount,
    outflowCount,
    inflow: canonicalDecimalString(inflow),
    outflow: canonicalDecimalString(outflow),
    net: canonicalDecimalString(net),
    openCount,
    openNet: canonicalDecimalString(openNet),
    matchedCount,
  };
}

/**
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r) both at index 0
 * and after leading whitespace, C0/C1 controls, or invisible Unicode format/filler characters.
 */
export function neutralizeBankStatementCsvFormula(raw: string): string {
  if (raw.length === 0) return '';
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.trimStart()) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.replace(LEADING_FORMULA_MASK_RE, ''))
  ) {
    return `'${raw}`;
  }
  return raw;
}

/**
 * Neutralizes formula payloads and quotes every text cell per RFC 4180 so locale-specific
 * delimiters (comma, semicolon, tab) or embedded quotes/newlines cannot split cells.
 */
export function escapeBankStatementCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeBankStatementCsvFormula(raw ?? '');
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats an amount or balance as a canonical decimal.js string (zero JS floats).
 * Non-numeric, leading-control, or formula-like values fall back to formula-neutralized RFC 4180 escaping.
 */
export function formatBankStatementCsvDecimalCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  if (raw.trim() === '') return '';
  const dec = parseFiniteDecimal(raw);
  if (!dec) {
    return escapeBankStatementCsvCell(raw);
  }
  const canonical = canonicalDecimalString(dec);
  return CANONICAL_DECIMAL_RE.test(canonical) ? canonical : escapeBankStatementCsvCell(raw);
}

/**
 * Builds a raw UTF-8 BOM (\uFEFF) RFC 4180 CRLF CSV export for filtered bank statement lines.
 */
export function buildBankStatementCsv(input: BuildBankStatementCsvInput): string {
  const h = input.labels.headers;
  const headerCells = [
    h.date,
    h.description,
    h.reference,
    h.direction,
    h.amount,
    h.balance,
    h.status,
    h.confidenceTier,
    h.voucherCode,
  ];

  const rows: string[] = [headerCells.map(escapeBankStatementCsvCell).join(',')];

  for (const line of input.lines) {
    const dir = classifyBankStatementDirection(line.amount);
    const tier = input.resolveConfidenceTier ? input.resolveConfidenceTier(line) : null;
    const confidenceLabel = tier ? (input.labels.confidence[tier] ?? tier) : '';
    const voucherCode = line.state.status === 'matched' ? line.state.code : '';
    const statusLabel = input.labels.status[line.state.status] ?? line.state.status;

    rows.push(
      [
        escapeBankStatementCsvCell(line.date),
        escapeBankStatementCsvCell(line.description),
        escapeBankStatementCsvCell(line.reference ?? ''),
        escapeBankStatementCsvCell(input.labels.direction[dir]),
        formatBankStatementCsvDecimalCell(line.amount),
        formatBankStatementCsvDecimalCell(line.balance),
        escapeBankStatementCsvCell(statusLabel),
        escapeBankStatementCsvCell(confidenceLabel),
        escapeBankStatementCsvCell(voucherCode),
      ].join(','),
    );
  }

  return `${BANK_STATEMENT_CSV_UTF8_BOM}${rows.join('\r\n')}\r\n`;
}

export function sanitizeBankStatementFilenameSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength = 48,
): string {
  const withoutInvisible = (raw ?? '').replace(INVISIBLE_FILENAME_CHARS_RE, '');
  const cleaned = normalizeBankStatementSearchText(withoutInvisible)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function sanitizeBankStatementCsvFilename(
  rawFilename: string,
  fallbackBase = 'bank-statement',
): string {
  const withoutExt = rawFilename.trim().replace(/\.csv[\s\p{Cc}\p{Cf}]*$/iu, '');
  const base = sanitizeBankStatementFilenameSegment(withoutExt, fallbackBase, 120);
  return sanitizeDownloadFilename(`${base}.csv`);
}

export function bankStatementCsvFilename(options: {
  orgSlug?: string | undefined;
  period?: string | undefined;
  bankAccount?: string | undefined;
  status?: BankStatementStatusFilter | undefined;
  direction?: BankStatementDirectionFilter | undefined;
  confidence?: ConfidenceFilter | undefined;
}): string {
  const slugSegment = options.orgSlug
    ? sanitizeBankStatementFilenameSegment(options.orgSlug, '')
    : '';
  const periodSegment =
    options.period && SAFE_PERIOD_RE.test(options.period) ? options.period : '';
  const accountSegment = options.bankAccount
    ? sanitizeBankStatementFilenameSegment(options.bankAccount, '', 24)
    : '';
  const statusSegment =
    options.status && options.status !== 'all'
      ? sanitizeBankStatementFilenameSegment(options.status, '', 16)
      : '';
  const directionSegment =
    options.direction && options.direction !== 'all'
      ? sanitizeBankStatementFilenameSegment(options.direction, '', 16)
      : '';
  const confidenceSegment =
    options.confidence && options.confidence !== 'all'
      ? sanitizeBankStatementFilenameSegment(options.confidence, '', 16)
      : '';

  const parts = [
    slugSegment,
    'bank-statement',
    periodSegment,
    accountSegment,
    statusSegment,
    directionSegment,
    confidenceSegment,
  ].filter((part) => part.length > 0);

  return sanitizeBankStatementCsvFilename(`${parts.join('-')}.csv`);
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
 * Triggers a browser CSV download with a sanitized filename and deferred URL.revokeObjectURL
 * cleanup, revoking immediately if anchor creation or click fails.
 */
export function downloadBankStatementCsv(filename: string, csvContent: string): boolean {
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

  const safeFilename = sanitizeBankStatementCsvFilename(filename);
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
          }, BANK_STATEMENT_CSV_REVOKE_DELAY_MS);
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
