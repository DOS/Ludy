// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese-diacritic-insensitive multi-token search, status and direction filters, exact decimal.js
// receipt/payment/net KPI summary, and formula-safe RFC 4180 CRLF UTF-8 BOM CSV export for Cash & Bank Vouchers.
import { isInflow, type CashVoucherView, type VoucherType } from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { sanitizeDownloadFilename } from './save-file.ts';

export const VOUCHERS_CSV_UTF8_BOM = '\uFEFF';
export const VOUCHERS_CSV_REVOKE_DELAY_MS = 10_000;

export const VOUCHER_STATUS_FILTERS = ['all', 'posted', 'reversed'] as const;
export type VoucherStatusFilter = (typeof VOUCHER_STATUS_FILTERS)[number];

export const VOUCHER_DIRECTION_FILTERS = ['all', 'receipts', 'payments'] as const;
export type VoucherDirectionFilter = (typeof VOUCHER_DIRECTION_FILTERS)[number];

export type VoucherDirection = Exclude<VoucherDirectionFilter, 'all'>;

export interface VouchersFilterState {
  query?: string | undefined;
  status?: VoucherStatusFilter | undefined;
  direction?: VoucherDirectionFilter | undefined;
}

export interface VoucherDirectionCounts {
  all: number;
  receipts: number;
  payments: number;
}

export interface VouchersSummary {
  totalCount: number;
  postedCount: number;
  reversedCount: number;
  receiptCount: number;
  paymentCount: number;
  totalReceipts: string;
  totalPayments: string;
  netMovement: string;
}

export interface VouchersCsvLabels {
  headers: {
    code: string;
    type: string;
    direction: string;
    date: string;
    party: string;
    partyTaxCode: string;
    personName: string;
    description: string;
    cashAccount: string;
    currency: string;
    amount: string;
    signedAmount: string;
    status: string;
    reversalDate: string;
    journalEntryId: string;
    notes: string;
  };
  types: Readonly<Record<VoucherType, string>>;
  direction: {
    receipt: string;
    payment: string;
  };
  status: {
    posted: string;
    reversed: string;
  };
  partialRowLabel: string;
  partialNotice: string;
}

export interface BuildVouchersCsvInput {
  items: readonly CashVoucherView[];
  currency: string;
  isPartial: boolean;
  labels: VouchersCsvLabels;
}

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r]/;
// Strip ASCII whitespace, C0/C1 controls, and invisible Unicode format/filler characters before
// testing for spreadsheet formula triggers (=, +, -, @, \t, \r).
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cf}\p{Cc}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0]+/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;
// Strict canonical signed base-10 decimal string (optional '-', no leading '+', no scientific notation).
const CANONICAL_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
// Base-10 decimal syntax without leading '+' (rejects hex, octal, binary, scientific notation).
const UNSIGNED_OR_NEGATIVE_DECIMAL_RE = /^-?(?:\d+(?:\.\d*)?|\.\d+)$/;
const NEGATIVE_ZERO_RE = /^-0+(?:\.0+)?$/;
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Normalizes Vietnamese and Latin text for diacritic-insensitive substring search:
 * decomposes NFD combining marks, maps d/D with stroke (đ/Đ) to d, lowercases,
 * and collapses whitespace.
 */
export function normalizeVoucherSearchText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Classifies a voucher type into 'receipts' (cash_receipt, bank_credit) or 'payments' (cash_payment, bank_debit).
 */
export function classifyVoucherDirection(type: VoucherType): VoucherDirection {
  return isInflow(type) ? 'receipts' : 'payments';
}

/**
 * Counts loaded vouchers by direction for quick-filter chip badges.
 */
export function countVoucherDirections(
  items: readonly Pick<CashVoucherView, 'type'>[],
): VoucherDirectionCounts {
  let receipts = 0;
  let payments = 0;
  for (const item of items) {
    if (isInflow(item.type)) {
      receipts += 1;
    } else {
      payments += 1;
    }
  }
  return {
    all: items.length,
    receipts,
    payments,
  };
}

/**
 * Filters vouchers by status (all/posted/reversed), direction (all/receipts/payments),
 * and Vietnamese-diacritic-insensitive multi-token search across code, counterparty/person,
 * description, and cash/bank account.
 */
export function filterVouchers<
  T extends Pick<
    CashVoucherView,
    'code' | 'type' | 'cashAccount' | 'description' | 'party' | 'personName' | 'reversal'
  >,
>(items: readonly T[], filters: VouchersFilterState = {}): T[] {
  const status = filters.status ?? 'all';
  const direction = filters.direction ?? 'all';
  const normalizedQuery = normalizeVoucherSearchText(filters.query ?? '');
  const tokens = normalizedQuery ? normalizedQuery.split(' ') : [];

  return items.filter((item) => {
    const isReversed = item.reversal !== null;
    if (status === 'posted' && isReversed) return false;
    if (status === 'reversed' && !isReversed) return false;

    if (direction !== 'all' && classifyVoucherDirection(item.type) !== direction) return false;

    if (tokens.length === 0) return true;

    const haystack = normalizeVoucherSearchText(
      [
        item.code,
        item.party?.name,
        item.party?.taxCode,
        item.personName,
        item.description,
        item.cashAccount,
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
  if (trimmed === '' || !UNSIGNED_OR_NEGATIVE_DECIMAL_RE.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    return dec.isFinite() ? dec : null;
  } catch {
    return null;
  }
}

function canonicalDecimalString(dec: DecimalValue): string {
  if (dec.isZero()) return '0';
  const fixed = dec.toFixed();
  const stripped = fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
  return NEGATIVE_ZERO_RE.test(stripped) || stripped === '' ? '0' : stripped;
}

/**
 * Computes exact decimal.js KPI totals over filtered vouchers.
 * Reversed vouchers are excluded from posted monetary sums and counted in `reversedCount`
 * so the UI discloses the exclusion clearly without double-counting undone entries.
 */
export function summarizeVouchers(
  items: readonly Pick<CashVoucherView, 'type' | 'amount' | 'reversal'>[],
): VouchersSummary {
  let postedCount = 0;
  let reversedCount = 0;
  let receiptCount = 0;
  let paymentCount = 0;
  let totalReceipts = new Decimal(0);
  let totalPayments = new Decimal(0);

  for (const item of items) {
    if (item.reversal !== null) {
      reversedCount += 1;
      continue;
    }
    postedCount += 1;
    const dec = parseFiniteDecimal(item.amount);
    const magnitude = dec ? dec.abs() : null;
    if (isInflow(item.type)) {
      receiptCount += 1;
      if (magnitude) totalReceipts = totalReceipts.plus(magnitude);
    } else {
      paymentCount += 1;
      if (magnitude) totalPayments = totalPayments.plus(magnitude);
    }
  }

  const netMovement = totalReceipts.minus(totalPayments);
  return {
    totalCount: items.length,
    postedCount,
    reversedCount,
    receiptCount,
    paymentCount,
    totalReceipts: canonicalDecimalString(totalReceipts),
    totalPayments: canonicalDecimalString(totalPayments),
    netMovement: canonicalDecimalString(netMovement),
  };
}

/**
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r) both raw at index 0
 * and when masked behind leading whitespace, control characters, or invisible Unicode format chars.
 */
export function neutralizeVoucherCsvFormula(raw: string): string {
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
 * delimiters (comma, semicolon, tab), quotes, or embedded newlines never split cells.
 */
export function escapeVoucherCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeVoucherCsvFormula(raw ?? '');
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats an amount as a canonical decimal.js string (zero JS float math).
 * Malformed or formula-like values (including leading '+' or masked payloads) fall back to
 * formula-neutralized RFC 4180 text escaping.
 */
export function formatVoucherDecimalCell(
  raw: string | null | undefined,
  options?: { negate?: boolean | undefined },
): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';

  // Reject any masked formula or leading '+', '=', '@', '\t', '\r' before numeric parsing.
  const unmasked = raw.replace(LEADING_WHITESPACE_AND_INVISIBLE_RE, '');
  const looksSignedNumeric = CANONICAL_DECIMAL_RE.test(trimmed) || UNSIGNED_OR_NEGATIVE_DECIMAL_RE.test(trimmed);
  if (
    !looksSignedNumeric ||
    (FORMULA_INJECTION_PREFIX_RE.test(raw) && !raw.startsWith('-')) ||
    (FORMULA_INJECTION_PREFIX_RE.test(unmasked) && !unmasked.startsWith('-')) ||
    (raw !== trimmed && FORMULA_INJECTION_PREFIX_RE.test(raw))
  ) {
    return escapeVoucherCsvCell(raw);
  }

  const dec = parseFiniteDecimal(trimmed);
  if (!dec) {
    return escapeVoucherCsvCell(raw);
  }
  const value = options?.negate ? dec.abs().negated() : dec.abs();
  const canonical = canonicalDecimalString(value);
  return CANONICAL_DECIMAL_RE.test(canonical) ? canonical : escapeVoucherCsvCell(raw);
}

function normalizeCurrencyCode(raw: string): string {
  const code = raw.trim().toUpperCase();
  return ISO_CURRENCY_RE.test(code) ? code : 'VND';
}

function formatFxNotes(item: CashVoucherView): string {
  if (!item.fxSettlements || item.fxSettlements.length === 0) return '';
  return item.fxSettlements
    .map((fx) => {
      const base = `FX ${fx.currency} ${fx.foreignAmount} @ ${fx.settlementRate}`;
      return fx.fxDiffAccount ? `${base} (${fx.fxDiffAccount}: ${fx.fxDiffVnd})` : base;
    })
    .join('; ');
}

/**
 * Builds a raw UTF-8 BOM (\uFEFF) RFC 4180 CRLF CSV export for filtered Cash & Bank Vouchers
 * with VN/Global column parity and an explicit disclosure row whenever `isPartial` is true.
 */
export function buildVouchersCsv(input: BuildVouchersCsvInput): string {
  const currency = normalizeCurrencyCode(input.currency);
  const h = input.labels.headers;
  const headerCells = [
    h.code,
    h.type,
    h.direction,
    h.date,
    h.party,
    h.partyTaxCode,
    h.personName,
    h.description,
    h.cashAccount,
    h.currency,
    h.amount,
    h.signedAmount,
    h.status,
    h.reversalDate,
    h.journalEntryId,
    h.notes,
  ];

  const lines: string[] = [headerCells.map(escapeVoucherCsvCell).join(',')];

  for (const item of input.items) {
    const inflow = isInflow(item.type);
    const isReversed = item.reversal !== null;
    const row = [
      escapeVoucherCsvCell(item.code),
      escapeVoucherCsvCell(input.labels.types[item.type] ?? item.type),
      escapeVoucherCsvCell(inflow ? input.labels.direction.receipt : input.labels.direction.payment),
      escapeVoucherCsvCell(item.date),
      escapeVoucherCsvCell(item.party?.name ?? ''),
      escapeVoucherCsvCell(item.party?.taxCode ?? ''),
      escapeVoucherCsvCell(item.personName ?? ''),
      escapeVoucherCsvCell(item.description),
      escapeVoucherCsvCell(item.cashAccount),
      escapeVoucherCsvCell(currency),
      formatVoucherDecimalCell(item.amount),
      formatVoucherDecimalCell(item.amount, { negate: !inflow }),
      escapeVoucherCsvCell(isReversed ? input.labels.status.reversed : input.labels.status.posted),
      escapeVoucherCsvCell(item.reversal?.entryDate ?? ''),
      escapeVoucherCsvCell(item.journalEntryId ?? ''),
      escapeVoucherCsvCell(formatFxNotes(item)),
    ];
    lines.push(row.join(','));
  }

  if (input.isPartial) {
    const emptyMiddle = Array.from({ length: headerCells.length - 2 }, () => escapeVoucherCsvCell(''));
    lines.push(
      [
        escapeVoucherCsvCell(input.labels.partialRowLabel),
        ...emptyMiddle,
        escapeVoucherCsvCell(input.labels.partialNotice),
      ].join(','),
    );
  }

  return `${VOUCHERS_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function sanitizeVoucherFilenameSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength = 48,
): string {
  const withoutInvisible = (raw ?? '').replace(INVISIBLE_FILENAME_CHARS_RE, '');
  const cleaned = normalizeVoucherSearchText(withoutInvisible)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function sanitizeVouchersCsvFilename(
  rawFilename: string,
  fallbackBase = 'vouchers',
): string {
  const withoutExt = rawFilename.trim().replace(/\.csv[\s\p{Cc}\p{Cf}]*$/iu, '');
  const base = sanitizeVoucherFilenameSegment(withoutExt, fallbackBase, 120);
  return sanitizeDownloadFilename(`${base}.csv`);
}

export function vouchersCsvFilename(options: {
  orgSlug?: string | undefined;
  type?: VoucherType | '' | undefined;
  direction?: VoucherDirectionFilter | undefined;
  status?: VoucherStatusFilter | undefined;
  from?: string | undefined;
  to?: string | undefined;
  partial?: boolean | undefined;
}): string {
  const slugSegment = options.orgSlug
    ? sanitizeVoucherFilenameSegment(options.orgSlug, '')
    : '';
  const typeSegment = options.type
    ? sanitizeVoucherFilenameSegment(options.type, '', 24)
    : '';
  const directionSegment =
    options.direction && options.direction !== 'all'
      ? sanitizeVoucherFilenameSegment(options.direction, '', 16)
      : '';
  const statusSegment =
    options.status && options.status !== 'all'
      ? sanitizeVoucherFilenameSegment(options.status, '', 16)
      : '';
  const fromSegment = options.from && SAFE_DATE_RE.test(options.from) ? options.from : '';
  const toSegment = options.to && SAFE_DATE_RE.test(options.to) ? options.to : '';
  const partialSegment = options.partial ? 'partial' : '';

  const parts = [
    slugSegment,
    'vouchers',
    typeSegment,
    directionSegment,
    statusSegment,
    fromSegment,
    toSegment,
    partialSegment,
  ].filter((part) => part.length > 0);

  return sanitizeVouchersCsvFilename(`${parts.join('-')}.csv`);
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
export function downloadVouchersCsv(filename: string, csvContent: string): boolean {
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

  const safeFilename = sanitizeVouchersCsvFilename(filename);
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
          }, VOUCHERS_CSV_REVOKE_DELAY_MS);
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
