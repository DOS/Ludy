// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic low-stock urgency triage and formula-safe PO reorder CSV helpers (#12744).
// All quantity and book-currency calculations strictly use decimal.js (@ludy/l10n-vn) with
// ISO 4217 CURRENCY_MINOR_UNITS precision (0dp VND/JPY, 2dp USD/EUR/GBP/SGD, 3dp KWD/BHD).
// Zero JS float arithmetic; 100% deterministic with AI off; UTF-8 BOM + RFC 4180 CRLF.
import {
  CURRENCY_MINOR_UNITS,
  STOCK_LEAD_DAYS_DEFAULT,
  type StockLowItem,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { sanitizeDownloadFilename } from './save-file.ts';

export const STOCK_REORDER_CSV_UTF8_BOM = '\uFEFF';
export const STOCK_REORDER_CSV_REVOKE_DELAY_MS = 10_000;

// Quantity accepted by stock.reorderDraft: positive decimal with up to six fractional digits.
export const STOCK_REORDER_QUANTITY_RE = /^(?=.*[1-9])[0-9]{1,14}(\.[0-9]{1,6})?$/;

export const STOCK_REORDER_URGENCY_KEYS = ['out_of_stock', 'critical', 'low'] as const;
export type StockReorderUrgency = (typeof STOCK_REORDER_URGENCY_KEYS)[number];

export const STOCK_REORDER_URGENCY_FILTERS = ['all', 'out_of_stock', 'critical'] as const;
export type StockReorderUrgencyFilter = (typeof STOCK_REORDER_URGENCY_FILTERS)[number];

const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const SAFE_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const NEGATIVE_ZERO_RE = /^-0+(?:\.0+)?$/;
const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r\n]/;
// Leading whitespace, C0/C1 controls, Unicode format chars, and invisible filler chars spreadsheets may strip before evaluating a formula.
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cf}\p{Cc}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0]+/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;
const ZERO = new Decimal(0);
const TWO = new Decimal(2);

export interface LowStockUnitSubtotal {
  unit: string;
  quantity: string;
}

export interface LowStockTriageSummary {
  totalCount: number;
  outOfStockCount: number;
  criticalCount: number;
  lowCount: number;
  countsByUrgency: Readonly<Record<StockReorderUrgency, number>>;
  supplierCount: number;
  totalOrderQuantity: string;
  orderQuantityByUnit: readonly LowStockUnitSubtotal[];
  editedCount: number;
  invalidQuantityCount: number;
  criticalThresholdDays: number;
}

export interface StockReorderPoCsvLabels {
  headers: {
    supplier: string;
    supplierEmail: string;
    urgency: string;
    code: string;
    name: string;
    unit: string;
    onHand: string;
    dailyOut: string;
    coverDays: string;
    suggestedQuantity: string;
    orderQuantity: string;
    currency: string;
    unitPrice: string;
    lineTotal: string;
    warehouses: string;
    notes: string;
  };
  urgency: Readonly<Record<StockReorderUrgency, string>>;
  unknownSupplier: string;
  cappedRowLabel: string;
  cappedNotice: string;
}

export interface BuildStockReorderPoCsvInput {
  items: readonly StockLowItem[];
  leadDays?: number | undefined;
  bookCurrency: string;
  liveQuantities?: Readonly<Record<string, string>> | undefined;
  unitCostByItemId?: Readonly<Record<string, string>> | undefined;
  capped?: boolean | undefined;
  labels: StockReorderPoCsvLabels;
}

/** Normalizes an ISO 4217 currency code to 3 uppercase ASCII letters, falling back to VND. */
export function normalizeBookCurrencyCode(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim().toUpperCase();
  return ISO_CURRENCY_RE.test(trimmed) ? trimmed : 'VND';
}

/** Returns ISO 4217 minor units from CURRENCY_MINOR_UNITS (defaulting unlisted codes safely to 2). */
export function getBookCurrencyMinorUnits(currency: string): number {
  const code = normalizeBookCurrencyCode(currency);
  return Object.hasOwn(CURRENCY_MINOR_UNITS, code) ? CURRENCY_MINOR_UNITS[code]! : 2;
}

function parseStrictDecimal(raw: string | null | undefined): DecimalValue | null {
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

/** Formats a decimal.js value to the exact minor-unit scale of its ISO 4217 book currency. */
export function formatBookCurrencyDecimal(value: DecimalValue, currency: string): string {
  const minorUnits = getBookCurrencyMinorUnits(currency);
  const rounded = value.toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
  const fixed = rounded.toFixed(minorUnits);
  return NEGATIVE_ZERO_RE.test(fixed) ? fixed.slice(1) : fixed;
}

/** Normalizes supplier delivery lead days to an integer >= 1, defaulting to STOCK_LEAD_DAYS_DEFAULT. */
export function normalizeLeadDays(leadDays: number | null | undefined): number {
  if (typeof leadDays === 'number' && Number.isFinite(leadDays) && leadDays >= 1) {
    return Math.trunc(leadDays);
  }
  return STOCK_LEAD_DAYS_DEFAULT;
}

/**
 * Computes the inclusive cover-day ceiling for the "critical" urgency bucket using decimal.js:
 * items with positive stock lasting at most half of the supplier delivery lead time (floor(leadDays / 2)).
 */
export function criticalCoverThresholdDays(leadDays?: number | undefined): number {
  const safeLead = normalizeLeadDays(leadDays);
  return Number(new Decimal(safeLead).div(TWO).toDecimalPlaces(0, Decimal.ROUND_FLOOR).toFixed(0));
}

/** Returns true when a reorder quantity string matches the positive 6-decimal server rule. */
export function isValidReorderQuantity(raw: string | null | undefined): boolean {
  return STOCK_REORDER_QUANTITY_RE.test((raw ?? '').trim());
}

/** Reads the effective live reorder quantity for an item, falling back to suggestedQuantity. */
export function resolveEffectiveReorderQuantity(
  item: Pick<StockLowItem, 'itemId' | 'suggestedQuantity'>,
  liveQuantities?: Readonly<Record<string, string>> | undefined,
): string {
  const live = liveQuantities && Object.hasOwn(liveQuantities, item.itemId)
    ? liveQuantities[item.itemId]
    : undefined;
  return (live ?? item.suggestedQuantity).trim();
}

/**
 * Classifies a low-stock item into a disjoint urgency tier using decimal.js:
 * - out_of_stock: onHand <= 0 (zero or negative book stock)
 * - critical: onHand > 0 and coverDays <= floor(leadDays / 2)
 * - low: onHand > 0 and coverDays > floor(leadDays / 2)
 */
export function classifyLowStockUrgency(
  item: Pick<StockLowItem, 'onHand' | 'coverDays'>,
  leadDays?: number | undefined,
): StockReorderUrgency {
  const onHandDec = parseStrictDecimal(item.onHand);
  if (onHandDec !== null) {
    if (onHandDec.lte(ZERO)) return 'out_of_stock';
  } else if (item.coverDays <= 0) {
    return 'out_of_stock';
  }
  const safeCover = Number.isFinite(item.coverDays) ? Math.max(0, Math.trunc(item.coverDays)) : 0;
  const threshold = new Decimal(criticalCoverThresholdDays(leadDays));
  return new Decimal(safeCover).lte(threshold) ? 'critical' : 'low';
}

/** Filters low-stock items by urgency pill without mutating input order. */
export function filterLowStockByUrgency(
  items: readonly StockLowItem[],
  filter: StockReorderUrgencyFilter,
  leadDays?: number | undefined,
): StockLowItem[] {
  if (filter === 'all') return [...items];
  return items.filter((item) => classifyLowStockUrgency(item, leadDays) === filter);
}

/**
 * Summarizes urgency counts, supplier group count, and exact decimal.js live reorder quantity totals.
 */
export function summarizeLowStockTriage(
  items: readonly StockLowItem[],
  leadDays?: number | undefined,
  liveQuantities?: Readonly<Record<string, string>> | undefined,
): LowStockTriageSummary {
  const counts: Record<StockReorderUrgency, number> = {
    out_of_stock: 0,
    critical: 0,
    low: 0,
  };
  const supplierKeys = new Set<string>();
  const totalsByUnit = new Map<string, DecimalValue>();
  let totalOrderQty = ZERO;
  let editedCount = 0;
  let invalidQuantityCount = 0;

  for (const item of items) {
    const urgency = classifyLowStockUrgency(item, leadDays);
    counts[urgency] += 1;
    supplierKeys.add(`${item.legalEntityId}:${item.supplier?.partyId ?? ''}`);

    const effectiveRaw = resolveEffectiveReorderQuantity(item, liveQuantities);
    const suggestedDec = parseStrictDecimal(item.suggestedQuantity);
    const effectiveDec = parseStrictDecimal(effectiveRaw);

    if (isValidReorderQuantity(effectiveRaw) && effectiveDec !== null) {
      totalOrderQty = totalOrderQty.plus(effectiveDec);
      const unitKey = item.unit.trim();
      const prev = totalsByUnit.get(unitKey) ?? ZERO;
      totalsByUnit.set(unitKey, prev.plus(effectiveDec));
    } else {
      invalidQuantityCount += 1;
    }

    if (effectiveDec !== null && suggestedDec !== null) {
      if (!effectiveDec.eq(suggestedDec)) editedCount += 1;
    } else if (effectiveRaw !== item.suggestedQuantity.trim()) {
      editedCount += 1;
    }
  }

  const fixedTotal = totalOrderQty.isZero() ? '0' : totalOrderQty.toFixed();
  const normalizedTotal = NEGATIVE_ZERO_RE.test(fixedTotal) ? fixedTotal.slice(1) : fixedTotal;
  const orderQuantityByUnit: LowStockUnitSubtotal[] = [];
  for (const [unit, qty] of totalsByUnit) {
    const fixed = qty.isZero() ? '0' : qty.toFixed();
    orderQuantityByUnit.push({
      unit,
      quantity: NEGATIVE_ZERO_RE.test(fixed) ? fixed.slice(1) : fixed,
    });
  }

  return {
    totalCount: items.length,
    outOfStockCount: counts.out_of_stock,
    criticalCount: counts.critical,
    lowCount: counts.low,
    countsByUrgency: counts,
    supplierCount: supplierKeys.size,
    totalOrderQuantity: normalizedTotal,
    orderQuantityByUnit,
    editedCount,
    invalidQuantityCount,
    criticalThresholdDays: criticalCoverThresholdDays(leadDays),
  };
}

/**
 * Neutralizes spreadsheet formula injection (=, +, -, @, \t, \r, \n) both at index 0
 * and after leading whitespace or invisible Unicode control/format/filler characters.
 */
export function neutralizeStockReorderCsvFormula(raw: string): string {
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

/** Neutralizes formula prefixes and quotes every text cell per RFC 4180. */
export function escapeStockReorderCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeStockReorderCsvFormula(raw ?? '');
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats a numeric cell via decimal.js (zero JS float math), normalizing -0 to 0.
 * When currency is provided, rounds to ISO 4217 CURRENCY_MINOR_UNITS with ROUND_HALF_UP.
 * Any non-numeric or formula-like payload is neutralized as a quoted text cell.
 */
export function formatStockReorderDecimalCell(
  raw: string | null | undefined,
  currency?: string | undefined,
): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  const dec = parseStrictDecimal(trimmed);
  if (!dec) {
    return escapeStockReorderCsvCell(raw);
  }
  const canonical = currency
    ? formatBookCurrencyDecimal(dec, currency)
    : dec.isZero()
      ? '0'
      : dec.toFixed();
  const normalized = NEGATIVE_ZERO_RE.test(canonical) ? canonical.slice(1) : canonical;
  return SAFE_SIGNED_DECIMAL_RE.test(normalized)
    ? normalized
    : escapeStockReorderCsvCell(raw);
}

/**
 * Builds a formula-safe UTF-8 BOM RFC 4180 CRLF Purchase Order reorder CSV reflecting
 * live edited reorder quantities and the organization's book currency.
 */
export function buildStockReorderPoCsv(input: BuildStockReorderPoCsvInput): string {
  const { items, leadDays, liveQuantities, unitCostByItemId, capped, labels } = input;
  const currency = normalizeBookCurrencyCode(input.bookCurrency);

  const headerCells = [
    labels.headers.supplier,
    labels.headers.supplierEmail,
    labels.headers.urgency,
    labels.headers.code,
    labels.headers.name,
    labels.headers.unit,
    labels.headers.onHand,
    labels.headers.dailyOut,
    labels.headers.coverDays,
    labels.headers.suggestedQuantity,
    labels.headers.orderQuantity,
    labels.headers.currency,
    labels.headers.unitPrice,
    labels.headers.lineTotal,
    labels.headers.warehouses,
    labels.headers.notes,
  ];
  const lines: string[] = [headerCells.map(escapeStockReorderCsvCell).join(',')];

  for (const item of items) {
    const urgency = classifyLowStockUrgency(item, leadDays);
    const supplierName = item.supplier?.name?.trim() ? item.supplier.name : labels.unknownSupplier;
    const supplierEmail = item.supplier?.email ?? '';
    const coverDaysCell =
      Number.isInteger(item.coverDays) && item.coverDays >= 0 ? String(item.coverDays) : '0';
    const orderQtyRaw = resolveEffectiveReorderQuantity(item, liveQuantities);
    const orderQtyDec = parseStrictDecimal(orderQtyRaw);

    const rawUnitCost =
      unitCostByItemId && Object.hasOwn(unitCostByItemId, item.itemId)
        ? unitCostByItemId[item.itemId]
        : undefined;
    const unitCostDec = parseStrictDecimal(rawUnitCost);
    const unitPriceCell =
      rawUnitCost !== undefined && rawUnitCost.trim() !== ''
        ? formatStockReorderDecimalCell(rawUnitCost, currency)
        : '';
    const lineTotalCell =
      unitCostDec !== null && orderQtyDec !== null && isValidReorderQuantity(orderQtyRaw)
        ? formatBookCurrencyDecimal(orderQtyDec.mul(unitCostDec), currency)
        : '';

    const warehouseSummary =
      item.byWarehouse && item.byWarehouse.length > 0
        ? item.byWarehouse.map((w) => `${w.code}: ${w.onHand}`).join(' · ')
        : '';

    lines.push(
      [
        escapeStockReorderCsvCell(supplierName),
        escapeStockReorderCsvCell(supplierEmail),
        escapeStockReorderCsvCell(labels.urgency[urgency]),
        escapeStockReorderCsvCell(item.code),
        escapeStockReorderCsvCell(item.name),
        escapeStockReorderCsvCell(item.unit),
        formatStockReorderDecimalCell(item.onHand),
        formatStockReorderDecimalCell(item.dailyOut),
        coverDaysCell,
        formatStockReorderDecimalCell(item.suggestedQuantity),
        formatStockReorderDecimalCell(orderQtyRaw),
        escapeStockReorderCsvCell(currency),
        unitPriceCell,
        lineTotalCell,
        escapeStockReorderCsvCell(warehouseSummary),
        '',
      ].join(','),
    );
  }

  if (capped) {
    lines.push(
      [
        escapeStockReorderCsvCell(labels.cappedRowLabel),
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        escapeStockReorderCsvCell(currency),
        '',
        '',
        '',
        escapeStockReorderCsvCell(labels.cappedNotice),
      ].join(','),
    );
  }

  return `${STOCK_REORDER_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

function sanitizeFilenameSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength = 48,
): string {
  const withoutInvisible = (raw ?? '').replace(INVISIBLE_FILENAME_CHARS_RE, '');
  const cleaned = withoutInvisible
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

export function sanitizeStockReorderCsvFilename(
  rawFilename: string,
  fallbackBase = 'stock-reorder-po',
): string {
  const withoutExt = rawFilename.replace(/\.csv$/i, '');
  const base = sanitizeFilenameSegment(withoutExt, fallbackBase, 120);
  return sanitizeDownloadFilename(`${base}.csv`);
}

export function stockReorderPoCsvFilename(options: {
  orgSlug?: string | undefined;
  supplierName?: string | null | undefined;
  filter?: StockReorderUrgencyFilter | undefined;
  capped?: boolean | undefined;
}): string {
  const slugSegment = options.orgSlug ? sanitizeFilenameSegment(options.orgSlug, '') : '';
  const supplierSegment = options.supplierName
    ? sanitizeFilenameSegment(options.supplierName, 'supplier')
    : '';
  const filterSegment =
    options.filter && options.filter !== 'all'
      ? sanitizeFilenameSegment(options.filter, '')
      : '';
  const cappedSegment = options.capped ? 'partial' : '';

  const parts = [
    slugSegment,
    'stock-reorder-po',
    supplierSegment,
    filterSegment,
    cappedSegment,
  ].filter((part) => part.length > 0);
  return sanitizeStockReorderCsvFilename(`${parts.join('-')}.csv`, 'stock-reorder-po');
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

/** Triggers a browser CSV download with sanitized filename and deferred Blob URL cleanup. */
export function downloadStockReorderCsv(filename: string, csvContent: string): boolean {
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

  const safeFilename = sanitizeStockReorderCsvFilename(filename);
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
          }, STOCK_REORDER_CSV_REVOKE_DELAY_MS);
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
