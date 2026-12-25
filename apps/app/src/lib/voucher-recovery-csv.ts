// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese-diacritic-insensitive search, decimal.js multi-currency exposure summarization,
// deterministic exposure/date sorting, and formula-safe RFC 4180 UTF-8 BOM CSV export
// for the Voided & Reversed Voucher Recovery Hub (/$slug/accounting/recovery).
import {
  CURRENCY_MINOR_UNITS,
  vietnamToday,
  type VoucherRecoveryFilterKind,
  type VoucherRecoveryItem,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';

export const VOUCHER_RECOVERY_CSV_UTF8_BOM = '\uFEFF';
export const VOUCHER_RECOVERY_CSV_REVOKE_DELAY_MS = 1000;

export const VOUCHER_RECOVERY_SORT_KEYS = [
  'newestReversed',
  'largestAmount',
  'voucherDate',
] as const;
export type VoucherRecoverySortKey = (typeof VOUCHER_RECOVERY_SORT_KEYS)[number];

export interface VoucherRecoveryCurrencyExposure {
  readonly currency: string;
  readonly minorUnits: number;
  readonly totalAmount: string;
  readonly count: number;
}

export interface VoucherRecoveryExposureSummary {
  readonly totalCount: number;
  readonly totalByCurrency: readonly VoucherRecoveryCurrencyExposure[];
  readonly filteredCount: number;
  readonly filteredByCurrency: readonly VoucherRecoveryCurrencyExposure[];
  readonly hasUnparseableAmount: boolean;
  readonly isFiltered: boolean;
}

const ZERO = new Decimal(0);
const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r\n]/;
// Strip standard whitespace plus invisible Unicode format/control/filler characters
// before testing for spreadsheet formula triggers (=, +, -, @, \t, \r, \n).
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cf}\p{Cc}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/u;
const SAFE_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const ISO_DATE_PARTS_RE = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export interface VoucherRecoveryCsvLabels {
  headers: {
    reference: string;
    kind: string;
    voucherDate: string;
    reversedDate: string;
    reversedAt: string;
    partyName: string;
    amount: string;
    currency: string;
    cashAccount: string;
    originalMemo: string;
    reason: string;
    originalEntryId: string;
    reversalEntryId: string;
    voucherId: string;
  };
  itemKind: {
    purchaseDocument: string;
    saleDocument: string;
    cashVoucher: string;
    journalVoucher: string;
  };
}

/**
 * Normalizes Vietnamese and Latin text for diacritic-insensitive substring search:
 * decomposes NFD combining marks, maps d/D with stroke (đ/Đ) to d, lowercases,
 * and collapses whitespace.
 */
export function normalizeVoucherRecoverySearchText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Filters voided/reversed vouchers by kind tab and Vietnamese-diacritic-insensitive
 * multi-token query across reference, counterparty/title/memo, reason, and entry IDs.
 */
export function filterVoucherRecoveryItems(
  items: readonly VoucherRecoveryItem[],
  kind: VoucherRecoveryFilterKind,
  query: string,
): VoucherRecoveryItem[] {
  const normalizedQuery = normalizeVoucherRecoverySearchText(query);
  const tokens = normalizedQuery ? normalizedQuery.split(' ') : [];

  return items.filter((item) => {
    if (kind !== 'all' && item.kind !== kind) return false;
    if (tokens.length === 0) return true;

    const haystack = normalizeVoucherRecoverySearchText(
      [
        item.reference,
        item.partyName,
        item.originalMemo,
        item.recoveryMemo,
        item.reason,
        item.id,
        item.reversalEntryId,
        item.originalEntryId,
      ]
        .filter((part): part is string => typeof part === 'string' && part.length > 0)
        .join(' '),
    );

    return tokens.every((token) => haystack.includes(token));
  });
}

/**
 * Normalizes an ISO 4217 currency code to uppercase 3-letter format, falling back to VND.
 */
export function normalizeVoucherRecoveryCurrency(
  currency: string | null | undefined,
  fallback = 'VND',
): string {
  const trimmed = (currency ?? '').trim().toUpperCase();
  if (trimmed && ISO_CURRENCY_RE.test(trimmed)) return trimmed;
  const fallbackTrimmed = fallback.trim().toUpperCase();
  return ISO_CURRENCY_RE.test(fallbackTrimmed) ? fallbackTrimmed : 'VND';
}

/**
 * Returns ISO 4217 minor-unit scale from CURRENCY_MINOR_UNITS
 * (0 for VND/JPY/KRW, 2 for USD/EUR/GBP/SGD, 3 for KWD/BHD, 4 for CLF).
 */
export function voucherRecoveryCurrencyMinorUnits(currency: string | null | undefined): number {
  const code = normalizeVoucherRecoveryCurrency(currency);
  return Object.hasOwn(CURRENCY_MINOR_UNITS, code) ? CURRENCY_MINOR_UNITS[code]! : 2;
}

function parseVoucherRecoveryDecimal(raw: string | null | undefined): DecimalValue | null {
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

function formatExposureDecimal(dec: DecimalValue, minorUnits: number): string {
  if (dec.isZero()) {
    return minorUnits > 0 ? ZERO.toFixed(minorUnits) : '0';
  }
  const places = Math.max(minorUnits, dec.decimalPlaces());
  return dec.toFixed(places);
}

function compareAsciiAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareIsoDateDesc(a: string, b: string): number {
  const aValid = ISO_DATE_PARTS_RE.test(a);
  const bValid = ISO_DATE_PARTS_RE.test(b);
  if (aValid && !bValid) return -1;
  if (!aValid && bValid) return 1;
  return compareAsciiAsc(b, a);
}

function compareTimestampDesc(a: string, b: string): number {
  const parsedA = Date.parse(a);
  const parsedB = Date.parse(b);
  const aFinite = Number.isFinite(parsedA);
  const bFinite = Number.isFinite(parsedB);
  if (aFinite && bFinite && parsedA !== parsedB) {
    return parsedB - parsedA;
  }
  if (aFinite && !bFinite) return -1;
  if (!aFinite && bFinite) return 1;
  return compareAsciiAsc(b, a);
}

function compareAmountAbsDesc(a: string, b: string): number {
  const decA = parseVoucherRecoveryDecimal(a);
  const decB = parseVoucherRecoveryDecimal(b);
  if (decA && decB) {
    return decB.abs().comparedTo(decA.abs());
  }
  if (decA && !decB) return -1;
  if (!decA && decB) return 1;
  return 0;
}

function summarizeByCurrency(
  items: readonly VoucherRecoveryItem[],
  primaryCurrency?: string | undefined,
): {
  readonly buckets: VoucherRecoveryCurrencyExposure[];
  readonly hasUnparseableAmount: boolean;
} {
  const normalizedPrimary = primaryCurrency
    ? normalizeVoucherRecoveryCurrency(primaryCurrency)
    : undefined;
  const map = new Map<
    string,
    { currency: string; minorUnits: number; total: DecimalValue; count: number }
  >();
  let hasUnparseableAmount = false;

  for (const item of items) {
    const currency = normalizeVoucherRecoveryCurrency(item.currency, normalizedPrimary ?? 'VND');
    const minorUnits = voucherRecoveryCurrencyMinorUnits(currency);
    const parsed = parseVoucherRecoveryDecimal(item.amount);
    if (parsed === null) {
      hasUnparseableAmount = true;
    }
    const magnitude = parsed ? parsed.abs() : ZERO;
    const existing = map.get(currency);
    if (existing) {
      existing.total = existing.total.plus(magnitude);
      existing.count += 1;
    } else {
      map.set(currency, { currency, minorUnits, total: magnitude, count: 1 });
    }
  }

  const ordered = [...map.values()].sort((a, b) => {
    if (normalizedPrimary) {
      const aPrimary = a.currency === normalizedPrimary ? 0 : 1;
      const bPrimary = b.currency === normalizedPrimary ? 0 : 1;
      if (aPrimary !== bPrimary) return aPrimary - bPrimary;
    }
    if (b.count !== a.count) return b.count - a.count;
    const amountCmp = b.total.comparedTo(a.total);
    if (amountCmp !== 0) return amountCmp;
    return compareAsciiAsc(a.currency, b.currency);
  });

  return {
    buckets: ordered.map((entry) => ({
      currency: entry.currency,
      minorUnits: entry.minorUnits,
      totalAmount: formatExposureDecimal(entry.total, entry.minorUnits),
      count: entry.count,
    })),
    hasUnparseableAmount,
  };
}

/**
 * Computes exact decimal.js multi-currency reversed-amount exposure totals across all loaded
 * items and currently filtered items. Sums absolute decimal magnitudes per ISO 4217 currency
 * so reversed exposure never nets to zero across signed rows.
 */
export function summarizeVoucherRecoveryExposure(
  allItems: readonly VoucherRecoveryItem[],
  filteredItems: readonly VoucherRecoveryItem[],
  options?: {
    readonly primaryCurrency?: string | undefined;
    readonly isFiltered?: boolean | undefined;
  },
): VoucherRecoveryExposureSummary {
  const totalSummary = summarizeByCurrency(allItems, options?.primaryCurrency);
  const filteredSummary = summarizeByCurrency(filteredItems, options?.primaryCurrency);
  return {
    totalCount: allItems.length,
    totalByCurrency: totalSummary.buckets,
    filteredCount: filteredItems.length,
    filteredByCurrency: filteredSummary.buckets,
    hasUnparseableAmount:
      totalSummary.hasUnparseableAmount || filteredSummary.hasUnparseableAmount,
    isFiltered: options?.isFiltered ?? filteredItems.length !== allItems.length,
  };
}

/**
 * Deterministically sorts voided/reversed vouchers by exposure or date using exact decimal.js
 * comparisons and stable tie-breakers so UI list order and CSV export order always match 1:1.
 */
export function sortVoucherRecoveryItems(
  items: readonly VoucherRecoveryItem[],
  sortBy: VoucherRecoverySortKey,
): VoucherRecoveryItem[] {
  return [...items].sort((a, b) => {
    let cmp = 0;
    if (sortBy === 'largestAmount') {
      cmp =
        compareAmountAbsDesc(a.amount, b.amount) ||
        compareAsciiAsc(
          normalizeVoucherRecoveryCurrency(a.currency),
          normalizeVoucherRecoveryCurrency(b.currency),
        ) ||
        compareIsoDateDesc(a.reversedDate, b.reversedDate) ||
        compareTimestampDesc(a.reversedAt, b.reversedAt) ||
        compareIsoDateDesc(a.voucherDate, b.voucherDate);
    } else if (sortBy === 'voucherDate') {
      cmp =
        compareIsoDateDesc(a.voucherDate, b.voucherDate) ||
        compareIsoDateDesc(a.reversedDate, b.reversedDate) ||
        compareTimestampDesc(a.reversedAt, b.reversedAt) ||
        compareAmountAbsDesc(a.amount, b.amount);
    } else {
      cmp =
        compareIsoDateDesc(a.reversedDate, b.reversedDate) ||
        compareTimestampDesc(a.reversedAt, b.reversedAt) ||
        compareAmountAbsDesc(a.amount, b.amount) ||
        compareIsoDateDesc(a.voucherDate, b.voucherDate);
    }
    return (
      cmp ||
      compareAsciiAsc(a.reference, b.reference) ||
      compareAsciiAsc(a.id, b.id) ||
      compareAsciiAsc(a.reversalEntryId, b.reversalEntryId)
    );
  });
}

/**
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r, \n) both at index 0
 * and after leading whitespace or invisible Unicode format/control characters.
 */
export function neutralizeVoucherRecoveryCsvFormula(raw: string): string {
  if (
    FORMULA_INJECTION_PREFIX.test(raw) ||
    FORMULA_INJECTION_PREFIX.test(raw.replace(LEADING_WHITESPACE_AND_INVISIBLE_RE, ''))
  ) {
    return `'${raw}`;
  }
  return raw;
}

/**
 * Neutralizes formula payloads and quotes every text cell per RFC 4180 so locale-specific
 * delimiters (comma, semicolon, tab) or embedded quotes/newlines cannot split cells.
 */
export function escapeVoucherRecoveryCsvCell(raw: string): string {
  const safe = neutralizeVoucherRecoveryCsvFormula(raw);
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats an amount as a canonical decimal.js string (zero JS float math).
 * Non-numeric or formula-like values fall back to formula-neutralized RFC 4180 escaping.
 */
export function formatVoucherRecoveryDecimalCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (!SAFE_SIGNED_DECIMAL_RE.test(trimmed)) {
    return escapeVoucherRecoveryCsvCell(raw);
  }
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite()) return escapeVoucherRecoveryCsvCell(raw);
    if (dec.isZero()) return '0';
    const canonical = dec.toFixed();
    return SAFE_SIGNED_DECIMAL_RE.test(canonical) ? canonical : escapeVoucherRecoveryCsvCell(raw);
  } catch {
    return escapeVoucherRecoveryCsvCell(raw);
  }
}

function resolveKindLabel(
  item: Pick<VoucherRecoveryItem, 'kind' | 'direction'>,
  labels: VoucherRecoveryCsvLabels['itemKind'],
): string {
  if (item.kind === 'document') {
    return item.direction === 'sale' ? labels.saleDocument : labels.purchaseDocument;
  }
  if (item.kind === 'cash_voucher') {
    return labels.cashVoucher;
  }
  return labels.journalVoucher;
}

/**
 * Builds an RFC 4180 CRLF UTF-8 BOM CSV audit log for filtered voided/reversed vouchers.
 */
export function buildVoucherRecoveryCsv(
  items: readonly VoucherRecoveryItem[],
  labels: VoucherRecoveryCsvLabels,
): string {
  const headerCells = [
    labels.headers.reference,
    labels.headers.kind,
    labels.headers.voucherDate,
    labels.headers.reversedDate,
    labels.headers.reversedAt,
    labels.headers.partyName,
    labels.headers.amount,
    labels.headers.currency,
    labels.headers.cashAccount,
    labels.headers.originalMemo,
    labels.headers.reason,
    labels.headers.originalEntryId,
    labels.headers.reversalEntryId,
    labels.headers.voucherId,
  ];

  const lines: string[] = [headerCells.map(escapeVoucherRecoveryCsvCell).join(',')];

  for (const item of items) {
    const row = [
      escapeVoucherRecoveryCsvCell(item.reference),
      escapeVoucherRecoveryCsvCell(resolveKindLabel(item, labels.itemKind)),
      escapeVoucherRecoveryCsvCell(item.voucherDate),
      escapeVoucherRecoveryCsvCell(item.reversedDate),
      escapeVoucherRecoveryCsvCell(item.reversedAt),
      escapeVoucherRecoveryCsvCell(item.partyName ?? ''),
      formatVoucherRecoveryDecimalCell(item.amount),
      escapeVoucherRecoveryCsvCell(item.currency),
      escapeVoucherRecoveryCsvCell(item.cashAccount ?? ''),
      escapeVoucherRecoveryCsvCell(item.originalMemo ?? ''),
      escapeVoucherRecoveryCsvCell(item.reason ?? ''),
      escapeVoucherRecoveryCsvCell(item.originalEntryId ?? ''),
      escapeVoucherRecoveryCsvCell(item.reversalEntryId),
      escapeVoucherRecoveryCsvCell(item.id),
    ];
    lines.push(row.join(','));
  }

  return `${VOUCHER_RECOVERY_CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

export function sanitizeVoucherRecoveryFilenameSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength = 48,
): string {
  const cleaned = (raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function sanitizeVoucherRecoveryCsvFilename(
  rawFilename: string,
  fallbackBase = 'voucher-recovery-audit',
): string {
  const withoutExt = rawFilename.replace(/\.csv$/i, '');
  const base = sanitizeVoucherRecoveryFilenameSegment(withoutExt, fallbackBase, 120);
  return `${base}.csv`;
}

function isValidIsoCalendarDate(raw: string): boolean {
  const match = ISO_DATE_PARTS_RE.exec(raw.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

/**
 * Resolves the YYYY-MM-DD calendar date used in voucher recovery audit CSV filenames:
 * - Valid explicit `dateStr` is preserved verbatim.
 * - Global orgs (`isGlobalPack === true`) use the user's local calendar ISO date.
 * - Vietnam orgs (`isGlobalPack !== true`) preserve `vietnamToday(now)` for 100% VN parity.
 */
export function resolveVoucherRecoveryCsvDate(options?: {
  readonly isGlobalPack?: boolean | undefined;
  readonly dateStr?: string | undefined;
  readonly now?: Date | undefined;
}): string {
  if (options?.dateStr && isValidIsoCalendarDate(options.dateStr)) {
    return options.dateStr.trim();
  }
  const safeNow =
    options?.now && Number.isFinite(options.now.getTime()) ? options.now : new Date();
  if (options?.isGlobalPack === true) {
    const year = String(safeNow.getFullYear()).padStart(4, '0');
    const month = String(safeNow.getMonth() + 1).padStart(2, '0');
    const day = String(safeNow.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  return vietnamToday(safeNow);
}

export function voucherRecoveryCsvFilename(options: {
  orgSlug?: string | undefined;
  days: number;
  kind: VoucherRecoveryFilterKind;
  dateStr?: string | undefined;
  isGlobalPack?: boolean | undefined;
  now?: Date | undefined;
}): string {
  const slugSegment = options.orgSlug
    ? sanitizeVoucherRecoveryFilenameSegment(options.orgSlug, '')
    : '';
  const daysSegment =
    Number.isInteger(options.days) && options.days > 0 ? `${String(options.days)}d` : '90d';
  const kindSegment = sanitizeVoucherRecoveryFilenameSegment(options.kind, 'all', 24);
  const safeDate = resolveVoucherRecoveryCsvDate({
    isGlobalPack: options.isGlobalPack,
    dateStr: options.dateStr,
    now: options.now,
  });
  const prefix = slugSegment ? `${slugSegment}-` : '';
  return sanitizeVoucherRecoveryCsvFilename(
    `${prefix}voucher-recovery-${kindSegment}-${daysSegment}-${safeDate}.csv`,
  );
}

/**
 * Triggers a browser CSV download using a sanitized filename and deferred object URL revocation
 * so browsers finish reading the Blob before cleanup.
 */
export function downloadVoucherRecoveryCsv(filename: string, csvContent: string): void {
  const safeFilename = sanitizeVoucherRecoveryCsvFilename(filename);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let anchor: HTMLAnchorElement | null = null;
  let clicked = false;
  try {
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = safeFilename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    clicked = true;
  } finally {
    anchor?.parentNode?.removeChild(anchor);
    if (clicked) {
      setTimeout(() => {
        URL.revokeObjectURL(url);
      }, VOUCHER_RECOVERY_CSV_REVOKE_DELAY_MS);
    } else {
      URL.revokeObjectURL(url);
    }
  }
}
