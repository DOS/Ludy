// SPDX-License-Identifier: AGPL-3.0-only
// Formula-safe UTF-8 BOM RFC 4180 CSV export helpers for Inventory Capital Health Workbench (#12204):
// Exports the loaded/filtered 60/90/180d+ slow-moving and dead stock aging schedule with raw UTF-8
// BOM, CRLF quoting, formula-injection neutralization (raw and after leading whitespace/invisible
// chars), canonical decimal.js strings, filename sanitization, deferred URL.revokeObjectURL cleanup,
// and explicit truncation disclosure rows when catalog scan or slow/dead list is truncated.
import type {
  FinanceInventoryHealthOut,
  InventorySlowDeadBucketKey,
  InventorySlowDeadSkuRowOut,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';

export const INVENTORY_HEALTH_CSV_UTF8_BOM = '\uFEFF';

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r]/;
// Leading ASCII whitespace, C0/C1 controls, or Unicode format/invisible chars spreadsheets may strip before evaluating a formula.
const LEADING_FORMULA_MASK_RE =
  /^[\s\p{Cc}\p{Cf}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0]+/u;
const SAFE_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const NEGATIVE_ZERO_RE = /^-0+(?:\.0+)?$/;
const CSV_NEEDS_QUOTING_RE = /[",;\t\r\n]/;
const VN_LEGACY_STOCK_ACCOUNT_CODES = new Set(['152', '153', '155', '156']);

export interface InventorySlowDeadCsvLabels {
  headers: {
    period: string;
    asOf: string;
    skuCode: string;
    skuName: string;
    stockAccount: string;
    bucket: string;
    daysIdle: string;
    closingQuantity: string;
    unit: string;
    unitCost: string;
    closingValue: string;
    currency: string;
    lastOutDate: string;
    lastInDate: string;
    neverSold: string;
    notes: string;
  };
  buckets: Readonly<Record<InventorySlowDeadBucketKey, string>>;
  yes: string;
  no: string;
  itemsTruncatedRowLabel: string;
  itemsTruncatedNotice: string;
  slowDeadTruncatedRowLabel: string;
  slowDeadTruncatedNotice: string;
}

export interface BuildInventorySlowDeadCsvInput {
  data: Pick<
    FinanceInventoryHealthOut,
    'period' | 'asOf' | 'itemsScanned' | 'itemsTruncated' | 'aging'
  >;
  rows: readonly InventorySlowDeadSkuRowOut[];
  bookCurrency: string;
  labels: InventorySlowDeadCsvLabels;
  isGlobalPack?: boolean | undefined;
}

/**
 * Neutralizes spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`) both raw and after
 * leading whitespace or invisible/control/format Unicode characters, then applies RFC 4180 quoting.
 */
export function sanitizeInventoryHealthCsvCell(raw: string | null | undefined): string {
  const value = raw ?? '';
  if (value.length === 0) return '';
  const unmasked = value.replace(LEADING_FORMULA_MASK_RE, '');
  const needsNeutralize =
    FORMULA_INJECTION_PREFIX_RE.test(value) ||
    FORMULA_INJECTION_PREFIX_RE.test(value.trimStart()) ||
    FORMULA_INJECTION_PREFIX_RE.test(unmasked);
  const safe = needsNeutralize ? `'${value}` : value;
  if (CSV_NEEDS_QUOTING_RE.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

/**
 * Preserves canonical decimal.js strings without JS floating-point drift, normalizing `-0` to `0`,
 * while neutralizing any non-numeric or formula-like payloads (including leading-invisible attacks).
 */
export function formatInventoryHealthDecimalCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (SAFE_SIGNED_DECIMAL_RE.test(trimmed)) {
    return NEGATIVE_ZERO_RE.test(trimmed) ? trimmed.slice(1) : trimmed;
  }
  const unmasked = raw.replace(LEADING_FORMULA_MASK_RE, '');
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(trimmed) ||
    FORMULA_INJECTION_PREFIX_RE.test(unmasked)
  ) {
    return sanitizeInventoryHealthCsvCell(raw);
  }
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite()) return sanitizeInventoryHealthCsvCell(raw);
    const fixed = dec.toFixed();
    const normalized = NEGATIVE_ZERO_RE.test(fixed) ? fixed.slice(1) : fixed;
    return SAFE_SIGNED_DECIMAL_RE.test(normalized)
      ? normalized
      : sanitizeInventoryHealthCsvCell(raw);
  } catch {
    return sanitizeInventoryHealthCsvCell(raw);
  }
}

/**
 * Builds a formula-safe UTF-8 BOM RFC 4180 CSV for the loaded/filtered 60/90/180d+ slow-moving
 * and dead stock schedule, appending explicit truncation disclosure rows whenever the catalog scan
 * (`data.itemsTruncated`) or slow/dead display cap (`data.aging.slowDeadTruncated`) is active.
 */
export function buildInventorySlowDeadCsv(input: BuildInventorySlowDeadCsvInput): string {
  const { data, rows, labels } = input;
  const currency = (input.bookCurrency || 'VND').trim().toUpperCase() || 'VND';
  const headerCells = [
    labels.headers.period,
    labels.headers.asOf,
    labels.headers.skuCode,
    labels.headers.skuName,
    labels.headers.stockAccount,
    labels.headers.bucket,
    labels.headers.daysIdle,
    labels.headers.closingQuantity,
    labels.headers.unit,
    labels.headers.unitCost,
    labels.headers.closingValue,
    labels.headers.currency,
    labels.headers.lastOutDate,
    labels.headers.lastInDate,
    labels.headers.neverSold,
    labels.headers.notes,
  ];
  const lines: string[] = [headerCells.map(sanitizeInventoryHealthCsvCell).join(',')];

  for (const row of rows) {
    const bucketLabel = labels.buckets[row.bucket] ?? row.bucket;
    const daysIdle =
      Number.isInteger(row.daysIdle) && row.daysIdle >= 0 ? String(row.daysIdle) : '0';
    const stockAccountCell =
      input.isGlobalPack === true && VN_LEGACY_STOCK_ACCOUNT_CODES.has(row.stockAccount)
        ? ''
        : row.stockAccount;

    lines.push(
      [
        sanitizeInventoryHealthCsvCell(data.period),
        sanitizeInventoryHealthCsvCell(data.asOf),
        sanitizeInventoryHealthCsvCell(row.code),
        sanitizeInventoryHealthCsvCell(row.name),
        sanitizeInventoryHealthCsvCell(stockAccountCell),
        sanitizeInventoryHealthCsvCell(bucketLabel),
        daysIdle,
        formatInventoryHealthDecimalCell(row.closingQuantity),
        sanitizeInventoryHealthCsvCell(row.unit),
        formatInventoryHealthDecimalCell(row.unitCost),
        formatInventoryHealthDecimalCell(row.closingValue),
        sanitizeInventoryHealthCsvCell(currency),
        sanitizeInventoryHealthCsvCell(row.lastOutDate ?? ''),
        sanitizeInventoryHealthCsvCell(row.lastInDate ?? ''),
        sanitizeInventoryHealthCsvCell(row.neverSold ? labels.yes : labels.no),
        '',
      ].join(','),
    );
  }

  if (data.itemsTruncated) {
    lines.push(
      [
        sanitizeInventoryHealthCsvCell(data.period),
        sanitizeInventoryHealthCsvCell(data.asOf),
        sanitizeInventoryHealthCsvCell(labels.itemsTruncatedRowLabel),
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        sanitizeInventoryHealthCsvCell(currency),
        '',
        '',
        '',
        sanitizeInventoryHealthCsvCell(labels.itemsTruncatedNotice),
      ].join(','),
    );
  }

  if (data.aging.slowDeadTruncated) {
    lines.push(
      [
        sanitizeInventoryHealthCsvCell(data.period),
        sanitizeInventoryHealthCsvCell(data.asOf),
        sanitizeInventoryHealthCsvCell(labels.slowDeadTruncatedRowLabel),
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        sanitizeInventoryHealthCsvCell(currency),
        '',
        '',
        '',
        sanitizeInventoryHealthCsvCell(labels.slowDeadTruncatedNotice),
      ].join(','),
    );
  }

  return `${INVENTORY_HEALTH_CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

export function sanitizeInventoryCsvFilenameSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength: number = 48,
): string {
  const cleaned = (raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function sanitizeInventoryCsvFilename(
  rawFilename: string,
  fallbackBase: string = 'inventory-health-export',
): string {
  const withoutExt = rawFilename.replace(/\.csv$/i, '');
  const base = sanitizeInventoryCsvFilenameSegment(withoutExt, fallbackBase, 120);
  return `${base}.csv`;
}

export function inventorySlowDeadCsvFilename(
  period: string,
  asOf: string,
  filter: 'all' | InventorySlowDeadBucketKey = 'all',
  orgSlug?: string,
): string {
  const slugSegment = orgSlug ? sanitizeInventoryCsvFilenameSegment(orgSlug, '') : '';
  const periodSegment = sanitizeInventoryCsvFilenameSegment(period, 'period');
  const asOfSegment = sanitizeInventoryCsvFilenameSegment(asOf, 'as-of');
  const filterSegment =
    filter === 'all' ? '' : `-${sanitizeInventoryCsvFilenameSegment(filter, 'bucket')}`;
  const prefix = slugSegment ? `${slugSegment}-` : '';
  return `${prefix}inventory-slow-dead-${periodSegment}-${asOfSegment}${filterSegment}.csv`;
}

const CSV_REVOKE_DELAY_MS = 1000;

export function downloadInventoryHealthCsv(filename: string, csvContent: string): boolean {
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
  const safeFilename = sanitizeInventoryCsvFilename(filename);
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
    return true;
  } finally {
    anchor?.parentNode?.removeChild(anchor);
    if (clicked) {
      setTimeout(() => {
        if (typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(url);
        }
      }, CSV_REVOKE_DELAY_MS);
    } else if (typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
  }
}
