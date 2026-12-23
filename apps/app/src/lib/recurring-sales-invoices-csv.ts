// SPDX-License-Identifier: AGPL-3.0-only
// Formula-safe UTF-8 BOM RFC-4180 CRLF CSV export helpers for Recurring Sales Invoices
// (/$slug/sales-invoices/recurring). Preserves canonical decimal.js strings and VN/Global copy parity.
import type {
  RecurringSalesInvoice,
  RecurringSalesInvoiceCadence,
  RecurringSalesInvoiceStatus,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import {
  computeScheduleEstimatedMrr,
  normalizeScheduleCurrency,
  type RecurringSalesCadenceFilter,
  type RecurringSalesFilter,
} from './recurring-sales-invoices.ts';
import { sanitizeDownloadFilename } from './save-file.ts';

export const RECURRING_SALES_INVOICES_CSV_UTF8_BOM = '\uFEFF';
const BLOB_REVOKE_DELAY_MS = 10_000;

export interface RecurringSalesInvoicesCsvLabels {
  headers: {
    name: string;
    status: string;
    cadence: string;
    dayOfMonth: string;
    startDate: string;
    endDate: string;
    nextRunOn: string;
    lastRunOn: string;
    buyerName: string;
    buyerTaxId: string;
    buyerEmail: string;
    subtotal: string;
    taxAmount: string;
    cycleTotal: string;
    estimatedMrr: string;
    currency: string;
    note: string;
  };
  statuses: Readonly<Record<RecurringSalesInvoiceStatus, string>>;
  cadences: Readonly<Record<RecurringSalesInvoiceCadence, string>>;
  consumerFallback: string;
}

export interface BuildRecurringSalesInvoicesCsvInput {
  items: readonly RecurringSalesInvoice[];
  defaultCurrency?: string | undefined;
  labels: RecurringSalesInvoicesCsvLabels;
}

type DecimalInstance = InstanceType<typeof Decimal>;

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r]/;
// Leading ASCII whitespace, C0/C1 controls, or Unicode invisible/format chars spreadsheets may strip before evaluating a formula.
const LEADING_FORMULA_MASK_RE =
  /^[\s\p{Cc}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0]+/u;
// Strict canonical decimal string (optional leading '-', no leading '+', no scientific notation or formula operators).
const CANONICAL_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
// Base-10 decimal syntax only (rejects hex/binary/octal/scientific inputs).
const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const NEGATIVE_ZERO_RE = /^-0+(?:\.0+)?$/;
const CSV_NEEDS_QUOTING_RE = /[",;\t\r\n]/;

function parseFiniteDecimal(raw: string | null | undefined): DecimalInstance | null {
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

function toCanonicalDecimalString(dec: DecimalInstance): string {
  if (dec.isZero()) return '0';
  const fixed = dec.toFixed();
  return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
}

function normalizeCanonicalDecimal(raw: string): string {
  if (NEGATIVE_ZERO_RE.test(raw)) return '0';
  if (!raw.includes('.')) return raw;
  const stripped = raw.replace(/\.?0+$/, '');
  return stripped === '-0' || stripped === '' ? '0' : stripped;
}

/**
 * Neutralizes spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`)
 * both raw and after leading whitespace, control, or Unicode invisible/format chars.
 */
export function neutralizeRecurringCsvText(raw: string): string {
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
 * Escapes a text cell per RFC 4180 after neutralizing spreadsheet formula triggers.
 */
export function escapeRecurringCsvTextCell(raw: string | null | undefined): string {
  const safe = neutralizeRecurringCsvText(raw ?? '');
  if (CSV_NEEDS_QUOTING_RE.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

/**
 * Formats a numeric amount as a canonical decimal string without JS float drift,
 * neutralizing any malformed or formula-like string as escaped text.
 */
export function formatRecurringCsvDecimalCell(raw: string | null | undefined): string {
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
    return escapeRecurringCsvTextCell(raw);
  }
  const parsed = parseFiniteDecimal(trimmed);
  if (parsed !== null) {
    const canonical = toCanonicalDecimalString(parsed);
    if (CANONICAL_DECIMAL_RE.test(canonical)) return canonical;
  }
  return escapeRecurringCsvTextCell(raw);
}

/**
 * Builds a formula-safe UTF-8 BOM RFC-4180 CRLF CSV of the filtered recurring sales invoice schedules,
 * including cycle subtotal, tax/VAT, cycle total, and decimal.js estimated MRR.
 */
export function buildRecurringSalesInvoicesCsv(input: BuildRecurringSalesInvoicesCsvInput): string {
  const fallbackCurrency = normalizeScheduleCurrency(input.defaultCurrency);
  const headerCells = [
    input.labels.headers.name,
    input.labels.headers.status,
    input.labels.headers.cadence,
    input.labels.headers.dayOfMonth,
    input.labels.headers.startDate,
    input.labels.headers.endDate,
    input.labels.headers.nextRunOn,
    input.labels.headers.lastRunOn,
    input.labels.headers.buyerName,
    input.labels.headers.buyerTaxId,
    input.labels.headers.buyerEmail,
    input.labels.headers.subtotal,
    input.labels.headers.taxAmount,
    input.labels.headers.cycleTotal,
    input.labels.headers.estimatedMrr,
    input.labels.headers.currency,
    input.labels.headers.note,
  ];
  const lines: string[] = [headerCells.map(escapeRecurringCsvTextCell).join(',')];

  for (const schedule of input.items) {
    const currency = normalizeScheduleCurrency(schedule.currency || fallbackCurrency);
    const hasValidTotal = parseFiniteDecimal(schedule.total) !== null;
    const estimatedMrrCell = hasValidTotal
      ? formatRecurringCsvDecimalCell(computeScheduleEstimatedMrr(schedule, currency))
      : '';
    const buyerName =
      schedule.buyer.name && schedule.buyer.name.trim().length > 0
        ? schedule.buyer.name
        : input.labels.consumerFallback;

    const rowCells = [
      escapeRecurringCsvTextCell(schedule.name),
      escapeRecurringCsvTextCell(input.labels.statuses[schedule.status] ?? schedule.status),
      escapeRecurringCsvTextCell(input.labels.cadences[schedule.cadence] ?? schedule.cadence),
      formatRecurringCsvDecimalCell(String(schedule.dayOfMonth)),
      escapeRecurringCsvTextCell(schedule.startDate),
      escapeRecurringCsvTextCell(schedule.endDate ?? ''),
      escapeRecurringCsvTextCell(schedule.nextRunOn ?? ''),
      escapeRecurringCsvTextCell(schedule.lastRunOn ?? ''),
      escapeRecurringCsvTextCell(buyerName),
      escapeRecurringCsvTextCell(schedule.buyer.taxCode ?? ''),
      escapeRecurringCsvTextCell(schedule.buyer.email ?? ''),
      formatRecurringCsvDecimalCell(schedule.subtotal),
      formatRecurringCsvDecimalCell(schedule.vatAmount),
      formatRecurringCsvDecimalCell(schedule.total),
      estimatedMrrCell,
      escapeRecurringCsvTextCell(currency),
      escapeRecurringCsvTextCell(schedule.note ?? ''),
    ];
    lines.push(rowCells.join(','));
  }

  return `${RECURRING_SALES_INVOICES_CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

export function sanitizeRecurringCsvSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength = 48,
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

export function sanitizeRecurringCsvFilename(
  rawFilename: string,
  fallbackBase = 'recurring-sales-invoices',
): string {
  const stripped = rawFilename.trim().replace(/\.csv[\s\p{Cc}\p{Cf}]*$/iu, '');
  const slugged = sanitizeRecurringCsvSegment(stripped, fallbackBase, 120);
  return sanitizeDownloadFilename(`${slugged}.csv`);
}

export function recurringSalesInvoicesCsvFilename(options: {
  todayIso: string;
  status?: RecurringSalesFilter | undefined;
  cadence?: RecurringSalesCadenceFilter | undefined;
  orgSlug?: string | undefined;
}): string {
  const slugSegment = options.orgSlug ? sanitizeRecurringCsvSegment(options.orgSlug, '') : '';
  const dateSegment = /^\d{4}-\d{2}-\d{2}$/.test(options.todayIso) ? options.todayIso : 'export';
  const suffixes: string[] = [];
  if (options.status && options.status !== 'all') suffixes.push(options.status);
  if (options.cadence && options.cadence !== 'all') suffixes.push(options.cadence);
  const filterSuffix = suffixes.length > 0 ? `-${suffixes.join('-')}` : '';
  const prefix = slugSegment ? `${slugSegment}-` : '';
  return sanitizeRecurringCsvFilename(`${prefix}recurring-sales-invoices${filterSuffix}-${dateSegment}.csv`);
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

export function downloadRecurringSalesInvoicesCsv(filename: string, csvContent: string): boolean {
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

  const safeFilename = sanitizeRecurringCsvFilename(filename);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let clicked = false;
  let revokeScheduled = false;
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = safeFilename;
    link.rel = 'noopener noreferrer';
    if (link.style && typeof link.style === 'object') {
      link.style.display = 'none';
    }
    document.body.appendChild(link);
    try {
      link.click();
      clicked = true;
    } finally {
      try {
        if (typeof link.remove === 'function') {
          link.remove();
        } else if (link.parentNode && typeof link.parentNode.removeChild === 'function') {
          link.parentNode.removeChild(link);
        }
      } catch {
        // Best-effort DOM cleanup.
      }
    }
    return true;
  } finally {
    if (clicked) {
      try {
        if (typeof setTimeout === 'function') {
          setTimeout(() => revokeObjectUrlSafely(url), BLOB_REVOKE_DELAY_MS);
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
