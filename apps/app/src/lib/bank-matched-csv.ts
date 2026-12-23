// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese-diacritic-insensitive search, status/source filters, decimal.js inflow/outflow/net totals,
// and formula-safe RFC 4180 CRLF UTF-8 BOM CSV audit export for Bank Matched (/$slug/bank/matched, #12296).
import type { BankMatchedLine } from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { sanitizeDownloadFilename } from './save-file.ts';

export const BANK_MATCHED_CSV_UTF8_BOM = '\uFEFF';
export const BANK_MATCHED_CSV_REVOKE_DELAY_MS = 1000;

export const BANK_MATCHED_STATUS_FILTERS = ['all', 'posted', 'reversed'] as const;
export type BankMatchedStatusFilter = (typeof BANK_MATCHED_STATUS_FILTERS)[number];

export const BANK_MATCHED_SOURCE_FILTERS = ['all', 'linked', 'auto', 'manual'] as const;
export type BankMatchedSourceFilter = (typeof BANK_MATCHED_SOURCE_FILTERS)[number];

export type BankMatchedSource = Exclude<BankMatchedSourceFilter, 'all'>;

export interface BankMatchedFilters {
  query?: string | undefined;
  status?: BankMatchedStatusFilter | undefined;
  source?: BankMatchedSourceFilter | undefined;
}

export interface BankMatchedTotals {
  totalCount: number;
  postedCount: number;
  reversedCount: number;
  inflow: string;
  outflow: string;
  net: string;
}

export interface BankMatchedCsvLabels {
  headers: {
    date: string;
    description: string;
    reference: string;
    direction: string;
    amount: string;
    signedAmount: string;
    voucherCode: string;
    voucherDate: string;
    party: string;
    approvedBy: string;
    approvedAt: string;
    source: string;
    how: string;
    status: string;
    reversalDate: string;
    proposalId: string;
  };
  direction: {
    inflow: string;
    outflow: string;
    zero: string;
  };
  source: {
    linked: string;
    auto: string;
    manual: string;
  };
  status: {
    posted: string;
    reversed: string;
  };
  noApprover: string;
  howLabel: (item: BankMatchedLine) => string;
}

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r]/;
// Strip standard whitespace plus invisible Unicode format/control/filler characters
// before testing for spreadsheet formula triggers (=, +, -, @, \t, \r).
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cf}\p{Cc}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0]+/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;
const SAFE_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const SAFE_PERIOD_RE = /^\d{4}-\d{2}$/;

/**
 * Normalizes Vietnamese and Latin text for diacritic-insensitive substring search:
 * decomposes NFD combining marks, maps d/D with stroke (đ/Đ) to d, lowercases,
 * and collapses whitespace.
 */
export function normalizeBankMatchedSearchText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Classifies how a reconciled bank statement line was matched:
 * - 'linked': linked to an existing posted voucher via bank_line_voucher_link (`linkId` present)
 * - 'auto': matched via matcher/Ly suggestion (`matchedBy.kind === 'suggested'`)
 * - 'manual': manually matched or legacy voucher without recorded suggestion
 */
export function classifyBankMatchedSource(item: Pick<BankMatchedLine, 'linkId' | 'matchedBy'>): BankMatchedSource {
  if (item.linkId) return 'linked';
  if (item.matchedBy?.kind === 'suggested') return 'auto';
  return 'manual';
}

/**
 * Filters reconciled bank lines by status (all/posted/reversed), source (all/linked/auto/manual),
 * and Vietnamese-diacritic-insensitive multi-token search across description, statement reference,
 * voucher code, counterparty, and approver.
 */
export function filterBankMatchedLines(
  items: readonly BankMatchedLine[],
  filters: BankMatchedFilters = {},
): BankMatchedLine[] {
  const status = filters.status ?? 'all';
  const source = filters.source ?? 'all';
  const normalizedQuery = normalizeBankMatchedSearchText(filters.query ?? '');
  const tokens = normalizedQuery ? normalizedQuery.split(' ') : [];

  return items.filter((item) => {
    const isReversed = item.reversal !== null;
    if (status === 'posted' && isReversed) return false;
    if (status === 'reversed' && !isReversed) return false;

    if (source !== 'all' && classifyBankMatchedSource(item) !== source) return false;

    if (tokens.length === 0) return true;

    const haystack = normalizeBankMatchedSearchText(
      [
        item.line.description,
        item.line.reference,
        item.voucher.code,
        item.party?.name,
        item.approvedBy?.name,
      ]
        .filter((part): part is string => typeof part === 'string' && part.length > 0)
        .join(' '),
    );

    return tokens.every((token) => haystack.includes(token));
  });
}

function parseFiniteDecimal(raw: string | null | undefined): DecimalValue | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || !SAFE_SIGNED_DECIMAL_RE.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    return dec.isFinite() ? dec : null;
  } catch {
    return null;
  }
}

function canonicalDecimalString(dec: DecimalValue): string {
  return dec.isZero() ? '0' : dec.toFixed();
}

/**
 * Computes exact decimal.js inflow, outflow, and net totals over filtered bank matched rows.
 * Reversed rows are excluded from posted inflow/outflow/net sums and counted in `reversedCount`
 * so the UI can disclose the exclusion clearly without double-counting undone entries.
 */
export function summarizeBankMatchedTotals(items: readonly BankMatchedLine[]): BankMatchedTotals {
  let postedCount = 0;
  let reversedCount = 0;
  let inflow = new Decimal(0);
  let outflow = new Decimal(0);

  for (const item of items) {
    if (item.reversal !== null) {
      reversedCount += 1;
      continue;
    }
    postedCount += 1;
    const dec = parseFiniteDecimal(item.line.amount);
    if (!dec) continue;
    if (dec.gt(0)) {
      inflow = inflow.plus(dec);
    } else if (dec.lt(0)) {
      outflow = outflow.plus(dec.abs());
    }
  }

  const net = inflow.minus(outflow);
  return {
    totalCount: items.length,
    postedCount,
    reversedCount,
    inflow: canonicalDecimalString(inflow),
    outflow: canonicalDecimalString(outflow),
    net: canonicalDecimalString(net),
  };
}

/**
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r) both at index 0
 * and after leading whitespace or invisible Unicode format/control characters.
 */
export function neutralizeBankMatchedCsvFormula(raw: string): string {
  if (raw.length === 0) return '';
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.trimStart()) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.replace(LEADING_WHITESPACE_AND_INVISIBLE_RE, ''))
  ) {
    return `'${raw}`;
  }
  return raw;
}

/**
 * Neutralizes formula payloads and quotes every text cell per RFC 4180 so locale-specific
 * delimiters (comma, semicolon, tab) or embedded quotes/newlines cannot split cells.
 */
export function escapeBankMatchedCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeBankMatchedCsvFormula(raw ?? '');
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats an amount as a canonical decimal.js string (zero JS float math).
 * Non-numeric or formula-like values fall back to formula-neutralized RFC 4180 escaping.
 */
export function formatBankMatchedDecimalCell(
  raw: string | null | undefined,
  options?: { unsigned?: boolean | undefined },
): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  const dec = parseFiniteDecimal(trimmed);
  if (!dec) {
    return escapeBankMatchedCsvCell(raw);
  }
  const value = options?.unsigned ? dec.abs() : dec;
  const canonical = canonicalDecimalString(value);
  return SAFE_SIGNED_DECIMAL_RE.test(canonical) ? canonical : escapeBankMatchedCsvCell(raw);
}

function resolveDirectionLabel(
  amount: string,
  labels: BankMatchedCsvLabels['direction'],
): string {
  const dec = parseFiniteDecimal(amount);
  if (!dec || dec.isZero()) return labels.zero;
  return dec.gt(0) ? labels.inflow : labels.outflow;
}

/**
 * Builds a raw UTF-8 BOM (\uFEFF) RFC 4180 CRLF CSV audit export for filtered reconciled bank lines.
 */
export function buildBankMatchedCsv(
  items: readonly BankMatchedLine[],
  labels: BankMatchedCsvLabels,
): string {
  const headerCells = [
    labels.headers.date,
    labels.headers.description,
    labels.headers.reference,
    labels.headers.direction,
    labels.headers.amount,
    labels.headers.signedAmount,
    labels.headers.voucherCode,
    labels.headers.voucherDate,
    labels.headers.party,
    labels.headers.approvedBy,
    labels.headers.approvedAt,
    labels.headers.source,
    labels.headers.how,
    labels.headers.status,
    labels.headers.reversalDate,
    labels.headers.proposalId,
  ];

  const lines: string[] = [headerCells.map(escapeBankMatchedCsvCell).join(',')];

  for (const item of items) {
    const source = classifyBankMatchedSource(item);
    const isReversed = item.reversal !== null;
    const row = [
      escapeBankMatchedCsvCell(item.line.date),
      escapeBankMatchedCsvCell(item.line.description),
      escapeBankMatchedCsvCell(item.line.reference ?? ''),
      escapeBankMatchedCsvCell(resolveDirectionLabel(item.line.amount, labels.direction)),
      formatBankMatchedDecimalCell(item.line.amount, { unsigned: true }),
      formatBankMatchedDecimalCell(item.line.amount),
      escapeBankMatchedCsvCell(item.voucher.code),
      escapeBankMatchedCsvCell(item.voucher.date),
      escapeBankMatchedCsvCell(item.party?.name ?? ''),
      escapeBankMatchedCsvCell(item.approvedBy?.name ?? labels.noApprover),
      escapeBankMatchedCsvCell(item.approvedAt ?? ''),
      escapeBankMatchedCsvCell(labels.source[source]),
      escapeBankMatchedCsvCell(labels.howLabel(item)),
      escapeBankMatchedCsvCell(isReversed ? labels.status.reversed : labels.status.posted),
      escapeBankMatchedCsvCell(item.reversal?.entryDate ?? ''),
      escapeBankMatchedCsvCell(item.proposalId ?? ''),
    ];
    lines.push(row.join(','));
  }

  return `${BANK_MATCHED_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function sanitizeBankMatchedFilenameSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength = 48,
): string {
  const withoutInvisible = (raw ?? '').replace(INVISIBLE_FILENAME_CHARS_RE, '');
  const cleaned = normalizeBankMatchedSearchText(withoutInvisible)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function sanitizeBankMatchedCsvFilename(
  rawFilename: string,
  fallbackBase = 'bank-matched',
): string {
  const withoutExt = rawFilename.replace(/\.csv$/i, '');
  const base = sanitizeBankMatchedFilenameSegment(withoutExt, fallbackBase, 120);
  return sanitizeDownloadFilename(`${base}.csv`);
}

export function bankMatchedCsvFilename(options: {
  orgSlug?: string | undefined;
  period?: string | undefined;
  bankAccount?: string | undefined;
  status?: BankMatchedStatusFilter | undefined;
  source?: BankMatchedSourceFilter | undefined;
  partial?: boolean | undefined;
}): string {
  const slugSegment = options.orgSlug
    ? sanitizeBankMatchedFilenameSegment(options.orgSlug, '')
    : '';
  const periodSegment =
    options.period && SAFE_PERIOD_RE.test(options.period) ? options.period : '';
  const accountSegment = options.bankAccount
    ? sanitizeBankMatchedFilenameSegment(options.bankAccount, 'all', 24)
    : 'all';
  const statusSegment =
    options.status && options.status !== 'all'
      ? sanitizeBankMatchedFilenameSegment(options.status, '', 16)
      : '';
  const sourceSegment =
    options.source && options.source !== 'all'
      ? sanitizeBankMatchedFilenameSegment(options.source, '', 16)
      : '';
  const partialSegment = options.partial ? 'partial' : '';

  const parts = [
    slugSegment,
    'bank-matched',
    periodSegment,
    accountSegment,
    statusSegment,
    sourceSegment,
    partialSegment,
  ].filter((part) => part.length > 0);

  return sanitizeBankMatchedCsvFilename(`${parts.join('-')}.csv`);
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
 * cleanup so browsers finish reading the Blob before revocation.
 */
export function downloadBankMatchedCsv(filename: string, csvContent: string): boolean {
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

  const safeFilename = sanitizeBankMatchedCsvFilename(filename);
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
          }, BANK_MATCHED_CSV_REVOKE_DELAY_MS);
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
