// SPDX-License-Identifier: AGPL-3.0-only
// Formula-safe RFC-4180 CRLF UTF-8 BOM CSV export helpers for the Fixed Assets & Prepaid Tools Register
// (/$slug/fixed-assets). Uses decimal.js (@ludy/l10n-vn Decimal) for canonical monetary strings with zero JS floats.
import type {
  DepreciationPreflightAnomalyCode,
  DepreciationPreflightItemStatus,
  DepreciationPreflightReport,
  FixedAsset,
  FixedAssetDisposalState,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import {
  deriveFixedAssetStatus,
  type FixedAssetKind,
  type FixedAssetLifecycleStatus,
  type FixedAssetStatusFilter,
  type FixedAssetTabFilter,
} from './fixed-assets.ts';
import { sanitizeDownloadFilename } from './save-file.ts';

export const FIXED_ASSETS_CSV_UTF8_BOM = '\uFEFF';

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r]/;
// Leading ASCII whitespace, C0/C1 controls, or Unicode format/invisible chars spreadsheets may strip before evaluating a formula.
const LEADING_FORMULA_MASK_RE = /^[\s\p{Cc}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0]+/u;
// Strict canonical signed decimal string (optional leading '-', no leading '+', no scientific notation or formula operators).
const CANONICAL_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
// Base-10 decimal syntax only (rejects hex/binary/octal/scientific inputs).
const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const NEGATIVE_ZERO_RE = /^-0+(?:\.0+)?$/;
const CSV_NEEDS_QUOTING_RE = /[",;\t\r\n]/;
const BLOB_REVOKE_DELAY_MS = 10_000;

export interface FixedAssetsCsvLabels {
  headers: {
    name: string;
    kind: string;
    status: string;
    assetAccount: string;
    accumulatedAccount: string;
    expenseAccount: string;
    startMonth: string;
    lastMonth: string;
    months: string;
    postedMonths: string;
    lastPostedMonth: string;
    cost: string;
    broughtForwardAmount: string;
    posted: string;
    remaining: string;
    currency: string;
    endedMonth: string;
    endedReason: string;
    disposalStatus: string;
  };
  kinds: Readonly<Record<FixedAssetKind, string>>;
  statuses: Readonly<Record<FixedAssetLifecycleStatus, string>>;
  disposalStates: Readonly<Record<Exclude<FixedAssetDisposalState, 'none'>, string>>;
}

export interface BuildFixedAssetsCsvInput {
  rows: readonly FixedAsset[];
  currency: string;
  labels: FixedAssetsCsvLabels;
}

function normalizeCanonicalDecimal(raw: string): string {
  if (NEGATIVE_ZERO_RE.test(raw)) return '0';
  if (!raw.includes('.')) return raw;
  const stripped = raw.replace(/\.?0+$/, '');
  return stripped === '-0' || stripped === '' ? '0' : stripped;
}

function toCanonicalDecimalString(dec: InstanceType<typeof Decimal>): string {
  if (dec.isZero()) return '0';
  const fixed = dec.toFixed();
  return normalizeCanonicalDecimal(fixed);
}

/**
 * Neutralizes spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`)
 * both raw and after leading ASCII whitespace, control chars, or invisible Unicode format/filler chars.
 */
export function neutralizeFixedAssetsCsvText(raw: string): string {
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
export function escapeFixedAssetsCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeFixedAssetsCsvText(raw ?? '');
  if (CSV_NEEDS_QUOTING_RE.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

/**
 * Formats a monetary amount as a canonical decimal.js string (zero JS float math),
 * normalizing negative zero and neutralizing malformed or formula-like payloads.
 */
export function formatFixedAssetsCsvDecimalCell(raw: string | null | undefined): string {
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
    return escapeFixedAssetsCsvCell(raw);
  }
  if (!STRICT_DECIMAL_RE.test(trimmed)) {
    return escapeFixedAssetsCsvCell(raw);
  }
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite() || Math.abs(dec.e) > 30) return escapeFixedAssetsCsvCell(raw);
    const canonical = toCanonicalDecimalString(dec);
    return CANONICAL_DECIMAL_RE.test(canonical) ? canonical : escapeFixedAssetsCsvCell(raw);
  } catch {
    return escapeFixedAssetsCsvCell(raw);
  }
}

function formatNonNegativeIntCell(value: number): string {
  return Number.isInteger(value) && value >= 0 ? String(value) : '0';
}

function resolveDisposalLabel(
  row: Pick<FixedAsset, 'kind' | 'disposal'>,
  labels: FixedAssetsCsvLabels['disposalStates'],
): string {
  if (row.kind !== 'fixed_asset' || row.disposal === 'none') {
    return '';
  }
  return labels[row.disposal] ?? row.disposal;
}

/**
 * Builds a raw UTF-8 BOM RFC-4180 CRLF CSV of the filtered fixed assets and prepaid schedules.
 */
export function buildFixedAssetsCsv(input: BuildFixedAssetsCsvInput): string {
  const currency = (input.currency || 'VND').trim().toUpperCase() || 'VND';
  const headerCells = [
    input.labels.headers.name,
    input.labels.headers.kind,
    input.labels.headers.status,
    input.labels.headers.assetAccount,
    input.labels.headers.accumulatedAccount,
    input.labels.headers.expenseAccount,
    input.labels.headers.startMonth,
    input.labels.headers.lastMonth,
    input.labels.headers.months,
    input.labels.headers.postedMonths,
    input.labels.headers.lastPostedMonth,
    input.labels.headers.cost,
    input.labels.headers.broughtForwardAmount,
    input.labels.headers.posted,
    input.labels.headers.remaining,
    input.labels.headers.currency,
    input.labels.headers.endedMonth,
    input.labels.headers.endedReason,
    input.labels.headers.disposalStatus,
  ];

  const lines: string[] = [headerCells.map(escapeFixedAssetsCsvCell).join(',')];

  for (const row of input.rows) {
    const lifecycleStatus = deriveFixedAssetStatus(row);
    const rowCells = [
      escapeFixedAssetsCsvCell(row.name),
      escapeFixedAssetsCsvCell(input.labels.kinds[row.kind] ?? row.kind),
      escapeFixedAssetsCsvCell(input.labels.statuses[lifecycleStatus] ?? lifecycleStatus),
      escapeFixedAssetsCsvCell(row.assetAccount),
      escapeFixedAssetsCsvCell(row.accumulatedAccount ?? ''),
      escapeFixedAssetsCsvCell(row.expenseAccount),
      escapeFixedAssetsCsvCell(row.startMonth),
      escapeFixedAssetsCsvCell(row.lastMonth),
      formatNonNegativeIntCell(row.months),
      formatNonNegativeIntCell(row.postedMonths),
      escapeFixedAssetsCsvCell(row.lastPostedMonth ?? ''),
      formatFixedAssetsCsvDecimalCell(row.cost),
      row.broughtForward ? formatFixedAssetsCsvDecimalCell(row.broughtForward.amount) : '',
      formatFixedAssetsCsvDecimalCell(row.posted),
      formatFixedAssetsCsvDecimalCell(row.remaining),
      escapeFixedAssetsCsvCell(currency),
      escapeFixedAssetsCsvCell(row.ended?.month ?? ''),
      escapeFixedAssetsCsvCell(row.ended?.reason ?? ''),
      escapeFixedAssetsCsvCell(resolveDisposalLabel(row, input.labels.disposalStates)),
    ];
    lines.push(rowCells.join(','));
  }

  return `${FIXED_ASSETS_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function sanitizeFixedAssetsCsvSegment(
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

export function sanitizeFixedAssetsCsvFilename(
  rawFilename: string,
  fallbackBase = 'fixed-assets',
): string {
  const stripped = rawFilename.trim().replace(/\.csv[\s\p{Cc}\p{Cf}]*$/iu, '');
  const slugged = sanitizeFixedAssetsCsvSegment(stripped, fallbackBase, 120);
  return sanitizeDownloadFilename(`${slugged}.csv`);
}

export function fixedAssetsCsvFilename(options: {
  todayIso: string;
  tab?: FixedAssetTabFilter | undefined;
  status?: FixedAssetStatusFilter | undefined;
  orgSlug?: string | undefined;
}): string {
  const slugSegment = options.orgSlug ? sanitizeFixedAssetsCsvSegment(options.orgSlug, '') : '';
  const dateSegment = /^\d{4}-\d{2}-\d{2}$/.test(options.todayIso) ? options.todayIso : 'export';
  const suffixes: string[] = [];
  if (options.tab && options.tab !== 'all') suffixes.push(options.tab);
  if (options.status && options.status !== 'all') suffixes.push(options.status);
  const filterSuffix = suffixes.length > 0 ? `-${suffixes.join('-')}` : '';
  const prefix = slugSegment ? `${slugSegment}-` : '';
  return sanitizeFixedAssetsCsvFilename(`${prefix}fixed-assets${filterSuffix}-${dateSegment}.csv`);
}

export interface DepreciationWorkpaperCsvLabels {
  headers: {
    month: string;
    name: string;
    kind: string;
    assetAccount: string;
    accumulatedAccount: string;
    expenseAccount: string;
    startMonth: string;
    lastMonth: string;
    months: string;
    status: string;
    cost: string;
    openingAccumulated: string;
    openingNbv: string;
    monthlyCharge: string;
    postedThisMonth: string;
    closingAccumulated: string;
    closingNbv: string;
    currency: string;
    anomalies: string;
  };
  kinds: Readonly<Record<FixedAssetKind, string>>;
  statuses: Readonly<Record<DepreciationPreflightItemStatus, string>>;
  anomalies: Readonly<Record<DepreciationPreflightAnomalyCode, string>>;
  totalRowLabel: string;
}

/**
 * Builds a formula-safe UTF-8 BOM RFC-4180 CRLF workpaper CSV for monthly depreciation & prepaid amortization (#13048).
 */
export function buildDepreciationPreflightWorkpaperCsv(
  report: DepreciationPreflightReport,
  labels: DepreciationWorkpaperCsvLabels,
): string {
  const currency = (report.currency || 'VND').trim().toUpperCase() || 'VND';
  const headerCells = [
    labels.headers.month,
    labels.headers.name,
    labels.headers.kind,
    labels.headers.assetAccount,
    labels.headers.accumulatedAccount,
    labels.headers.expenseAccount,
    labels.headers.startMonth,
    labels.headers.lastMonth,
    labels.headers.months,
    labels.headers.status,
    labels.headers.cost,
    labels.headers.openingAccumulated,
    labels.headers.openingNbv,
    labels.headers.monthlyCharge,
    labels.headers.postedThisMonth,
    labels.headers.closingAccumulated,
    labels.headers.closingNbv,
    labels.headers.currency,
    labels.headers.anomalies,
  ];

  const lines: string[] = [headerCells.map(escapeFixedAssetsCsvCell).join(',')];

  for (const item of report.items) {
    const anomalyText = item.anomalyCodes.map((code) => labels.anomalies[code] ?? code).join('; ');
    lines.push(
      [
        escapeFixedAssetsCsvCell(report.month),
        escapeFixedAssetsCsvCell(item.name),
        escapeFixedAssetsCsvCell(labels.kinds[item.kind] ?? item.kind),
        escapeFixedAssetsCsvCell(item.assetAccount),
        escapeFixedAssetsCsvCell(item.accumulatedAccount ?? ''),
        escapeFixedAssetsCsvCell(item.expenseAccount),
        escapeFixedAssetsCsvCell(item.startMonth),
        escapeFixedAssetsCsvCell(item.lastMonth),
        formatNonNegativeIntCell(item.months),
        escapeFixedAssetsCsvCell(labels.statuses[item.status] ?? item.status),
        formatFixedAssetsCsvDecimalCell(item.cost),
        formatFixedAssetsCsvDecimalCell(item.openingAccumulated),
        formatFixedAssetsCsvDecimalCell(item.openingNbv),
        formatFixedAssetsCsvDecimalCell(item.monthlyCharge),
        formatFixedAssetsCsvDecimalCell(item.postedThisMonthAmount),
        formatFixedAssetsCsvDecimalCell(item.closingAccumulated),
        formatFixedAssetsCsvDecimalCell(item.closingNbv),
        escapeFixedAssetsCsvCell(currency),
        escapeFixedAssetsCsvCell(anomalyText),
      ].join(','),
    );
  }

  lines.push(
    [
      escapeFixedAssetsCsvCell(report.month),
      escapeFixedAssetsCsvCell(labels.totalRowLabel),
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      formatFixedAssetsCsvDecimalCell(report.totalCost),
      formatFixedAssetsCsvDecimalCell(report.openingAccumulated),
      formatFixedAssetsCsvDecimalCell(report.openingNbv),
      formatFixedAssetsCsvDecimalCell(report.dueMonthlyCharge),
      formatFixedAssetsCsvDecimalCell(report.postedThisMonthTotal),
      formatFixedAssetsCsvDecimalCell(report.closingAccumulated),
      formatFixedAssetsCsvDecimalCell(report.closingNbv),
      escapeFixedAssetsCsvCell(currency),
      '',
    ].join(','),
  );

  return `${FIXED_ASSETS_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function depreciationPreflightCsvFilename(options: {
  month: string;
  orgSlug?: string | undefined;
}): string {
  const slugSegment = options.orgSlug ? sanitizeFixedAssetsCsvSegment(options.orgSlug, '') : '';
  const monthSegment = /^\d{4}-\d{2}$/.test(options.month) ? options.month : 'schedule';
  const prefix = slugSegment ? `${slugSegment}-` : '';
  return sanitizeFixedAssetsCsvFilename(`${prefix}depreciation-workpaper-${monthSegment}.csv`);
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

export function downloadFixedAssetsCsv(filename: string, csvContent: string): boolean {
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

  const safeFilename = sanitizeFixedAssetsCsvFilename(filename);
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
        // Best-effort DOM cleanup so click errors are not masked.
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
