// SPDX-License-Identifier: AGPL-3.0-only
// Formula-safe UTF-8 BOM RFC 4180 CRLF Close Readiness Sign-Off CSV builders for Month-End and
// Year-End checklists (#12790): computes completion percentages with decimal.js, enforces VN vs
// Global item filtering, neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r,
// \n, leading whitespace, and invisible Unicode control/format/filler characters), sanitizes
// download filenames, and performs safe Blob downloads with deferred URL.revokeObjectURL cleanup.
import type { MonthCloseItem, MonthCloseKey, YearEndItem, YearEndKey } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import {
  filterMonthCloseItems,
  monthClosePhaseStates,
  type MonthClosePhaseId,
  type MonthClosePhaseState,
} from './month-close.ts';
import { sanitizeDownloadFilename } from './save-file.ts';
import { filterYearEndItems } from './year-end.ts';

export const CLOSE_READINESS_CSV_UTF8_BOM = '\uFEFF';
export const CLOSE_READINESS_CSV_REVOKE_DELAY_MS = 1000;

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r\n]/;
// Strip standard whitespace plus C0/C1 controls, lone surrogates, and invisible Unicode format/filler
// characters before testing for spreadsheet formula triggers (=, +, -, @, \t, \r, \n).
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cf}\p{Cc}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0]+/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;
const SAFE_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const SAFE_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export type YearEndClosePhaseId = 'reconciliation' | 'closingLock' | 'statementsFilings';

export function monthClosePhaseOf(key: MonthCloseKey): MonthClosePhaseId {
  switch (key) {
    case 'proposals':
    case 'invoices':
      return 'documents';
    case 'bank':
    case 'cash':
    case 'advances':
    case 'marketplace':
      return 'bankCash';
    case 'stock':
    case 'vat':
    case 'depreciation':
    case 'opening_depreciation':
      return 'taxAssets';
    case 'lock':
      return 'lock';
  }
}

export function yearEndPhaseOf(key: YearEndKey): YearEndClosePhaseId {
  switch (key) {
    case 'balances':
    case 'depreciation':
    case 'stock_count':
      return 'reconciliation';
    case 'closing_entry':
    case 'result_carried':
    case 'months_locked':
      return 'closingLock';
    case 'statements':
    case 'cit':
    case 'pit':
    case 'household_return':
    case 'einvoice_series':
      return 'statementsFilings';
  }
}

/**
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r, \n) both at index 0
 * and after leading whitespace or invisible Unicode control/format/filler characters.
 */
export function neutralizeCloseReadinessCsvFormula(raw: string): string {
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
 * Neutralizes formula payloads and quotes every text cell per RFC 4180 so locale delimiters
 * or embedded quotes/newlines cannot split or inject spreadsheet cells.
 */
export function escapeCloseReadinessCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeCloseReadinessCsvFormula(raw ?? '');
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats a finite numeric value via decimal.js (zero JS float math).
 * Non-numeric or formula-like values fall back to formula-neutralized RFC 4180 escaping.
 */
export function formatCloseReadinessDecimalCell(raw: string | number | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const text = typeof raw === 'number' ? (Number.isFinite(raw) ? String(raw) : '') : raw.trim();
  if (text === '') return '';
  if (!SAFE_SIGNED_DECIMAL_RE.test(text)) {
    return escapeCloseReadinessCsvCell(typeof raw === 'string' ? raw : String(raw));
  }
  try {
    const dec = new Decimal(text);
    if (!dec.isFinite()) return escapeCloseReadinessCsvCell(text);
    const canonical = dec.isZero() ? '0' : dec.toFixed();
    return SAFE_SIGNED_DECIMAL_RE.test(canonical) ? canonical : escapeCloseReadinessCsvCell(text);
  } catch {
    return escapeCloseReadinessCsvCell(text);
  }
}

/**
 * Computes exact completion percentage (`0.0` to `100.0`, 1 decimal place) using decimal.js.
 */
export function computeCloseCompletionPct(doneCount: number, totalCount: number): string {
  if (!Number.isFinite(totalCount) || totalCount <= 0) return '0.0';
  const safeTotal = Math.trunc(totalCount);
  const safeDone = Math.max(0, Math.min(safeTotal, Math.trunc(Number.isFinite(doneCount) ? doneCount : 0)));
  return new Decimal(safeDone)
    .mul(100)
    .div(safeTotal)
    .toDecimalPlaces(1, Decimal.ROUND_HALF_UP)
    .toFixed(1);
}

export interface MonthCloseSignoffCsvLabels {
  headers: Readonly<
    Record<
      | 'month'
      | 'pack'
      | 'entity'
      | 'currency'
      | 'completionPct'
      | 'openItemsTotal'
      | 'phase'
      | 'phaseStatus'
      | 'itemKey'
      | 'status'
      | 'openCount'
      | 'details',
      string
    >
  >;
  packLabel: string;
  phaseLabel: (phase: MonthClosePhaseId) => string;
  phaseStatusLabel: (status: MonthClosePhaseState['status']) => string;
  statusLabel: (open: boolean) => string;
  itemDetail: (item: MonthCloseItem) => string;
}

export interface BuildMonthCloseSignoffCsvInput {
  month: string;
  entityName: string;
  bookCurrency: string;
  isGlobal: boolean;
  items: readonly MonthCloseItem[];
  labels: MonthCloseSignoffCsvLabels;
}

export function isMonthCloseItemOpen(item: MonthCloseItem): boolean {
  return item.count > 0 || (item.key === 'bank' && Boolean(item.bankBalanceMismatch));
}

export function buildMonthCloseSignoffCsv(input: BuildMonthCloseSignoffCsvInput): string {
  const { labels } = input;
  const bookCurrency = (input.bookCurrency || 'VND').trim().toUpperCase() || 'VND';
  const filtered = filterMonthCloseItems(input.items, { isGlobal: input.isGlobal });
  const phaseStateMap = new Map(
    monthClosePhaseStates(filtered, { isGlobal: input.isGlobal }).map((phase) => [phase.id, phase.status]),
  );
  const openTotal = filtered.filter(isMonthCloseItemOpen).length;
  const doneTotal = filtered.length - openTotal;
  const completionPct = computeCloseCompletionPct(doneTotal, filtered.length);

  const h = labels.headers;
  const headerLine = [
    h.month,
    h.pack,
    h.entity,
    h.currency,
    h.completionPct,
    h.openItemsTotal,
    h.phase,
    h.phaseStatus,
    h.itemKey,
    h.status,
    h.openCount,
    h.details,
  ]
    .map(escapeCloseReadinessCsvCell)
    .join(',');

  const lines: string[] = [headerLine];
  for (const item of filtered) {
    const open = isMonthCloseItemOpen(item);
    const openCount =
      item.count > 0 ? item.count : item.key === 'bank' && item.bankBalanceMismatch ? item.bankBalanceMismatch.count : 0;
    const phaseId = monthClosePhaseOf(item.key);
    const phaseStatus = phaseStateMap.get(phaseId) ?? 'upcoming';

    lines.push(
      [
        escapeCloseReadinessCsvCell(input.month),
        escapeCloseReadinessCsvCell(labels.packLabel),
        escapeCloseReadinessCsvCell(input.entityName),
        escapeCloseReadinessCsvCell(bookCurrency),
        formatCloseReadinessDecimalCell(completionPct),
        formatCloseReadinessDecimalCell(openTotal),
        escapeCloseReadinessCsvCell(labels.phaseLabel(phaseId)),
        escapeCloseReadinessCsvCell(labels.phaseStatusLabel(phaseStatus)),
        escapeCloseReadinessCsvCell(item.key),
        escapeCloseReadinessCsvCell(labels.statusLabel(open)),
        formatCloseReadinessDecimalCell(openCount),
        escapeCloseReadinessCsvCell(labels.itemDetail(item)),
      ].join(','),
    );
  }

  return `${CLOSE_READINESS_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export type YearEndItemStatusCode = 'open' | 'done' | 'waiting' | 'na';

export interface YearEndSignoffCsvLabels {
  headers: Readonly<
    Record<
      | 'fiscalYear'
      | 'fiscalYearEndMonth'
      | 'pack'
      | 'entity'
      | 'yearStatus'
      | 'completionPct'
      | 'openItemsTotal'
      | 'phase'
      | 'itemKey'
      | 'status'
      | 'openCount'
      | 'dueDate'
      | 'details',
      string
    >
  >;
  packLabel: string;
  yearStatusLabel: string;
  phaseLabel: (phase: YearEndClosePhaseId) => string;
  statusLabel: (status: YearEndItemStatusCode) => string;
  itemDetail: (item: YearEndItem) => string;
}

export interface BuildYearEndSignoffCsvInput {
  year: number;
  fiscalYearEndMonth: number;
  over: boolean;
  entityName: string;
  isGlobal: boolean;
  items: readonly YearEndItem[];
  labels: YearEndSignoffCsvLabels;
}

export function yearEndStatusCode(item: YearEndItem): YearEndItemStatusCode {
  if (item.state === 'done') return 'done';
  if (item.state === 'na') return 'na';
  return item.waiting ? 'waiting' : 'open';
}

export function buildYearEndSignoffCsv(input: BuildYearEndSignoffCsvInput): string {
  const { labels } = input;
  const filtered = filterYearEndItems(input.items, { isGlobal: input.isGlobal });
  const applicable = filtered.filter((item) => item.state !== 'na');
  const openTotal = applicable.filter((item) => item.state === 'open').length;
  const doneTotal = applicable.filter((item) => item.state === 'done').length;
  const completionPct = computeCloseCompletionPct(doneTotal, applicable.length);
  const rawFye = Math.trunc(input.fiscalYearEndMonth);
  const safeFyeMonth = rawFye >= 1 && rawFye <= 12 ? String(rawFye).padStart(2, '0') : '12';

  const h = labels.headers;
  const headerLine = [
    h.fiscalYear,
    h.fiscalYearEndMonth,
    h.pack,
    h.entity,
    h.yearStatus,
    h.completionPct,
    h.openItemsTotal,
    h.phase,
    h.itemKey,
    h.status,
    h.openCount,
    h.dueDate,
    h.details,
  ]
    .map(escapeCloseReadinessCsvCell)
    .join(',');

  const lines: string[] = [headerLine];
  for (const item of filtered) {
    const status = yearEndStatusCode(item);
    const openCount =
      item.state === 'open'
        ? item.count > 0
          ? item.count
          : item.key === 'depreciation' && item.unregistered
            ? item.unregistered
            : 0
        : 0;
    const dueDate = !input.isGlobal && item.state === 'open' && item.due ? item.due : '';
    const phaseId = yearEndPhaseOf(item.key);

    lines.push(
      [
        formatCloseReadinessDecimalCell(input.year),
        escapeCloseReadinessCsvCell(safeFyeMonth),
        escapeCloseReadinessCsvCell(labels.packLabel),
        escapeCloseReadinessCsvCell(input.entityName),
        escapeCloseReadinessCsvCell(labels.yearStatusLabel),
        formatCloseReadinessDecimalCell(completionPct),
        formatCloseReadinessDecimalCell(openTotal),
        escapeCloseReadinessCsvCell(labels.phaseLabel(phaseId)),
        escapeCloseReadinessCsvCell(item.key),
        escapeCloseReadinessCsvCell(labels.statusLabel(status)),
        formatCloseReadinessDecimalCell(openCount),
        escapeCloseReadinessCsvCell(dueDate),
        escapeCloseReadinessCsvCell(labels.itemDetail(item)),
      ].join(','),
    );
  }

  return `${CLOSE_READINESS_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

function sanitizeCloseFilenameSegment(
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

export function sanitizeCloseReadinessCsvFilename(
  rawFilename: string,
  fallbackBase = 'close-readiness-signoff',
): string {
  const withoutExt = rawFilename.replace(/\.csv$/i, '');
  const base = sanitizeCloseFilenameSegment(withoutExt, fallbackBase, 120);
  return sanitizeDownloadFilename(`${base}.csv`);
}

export function monthCloseSignoffCsvFilename(options: {
  orgSlug?: string | undefined;
  month?: string | undefined;
  isGlobal?: boolean | undefined;
}): string {
  const slugSegment = options.orgSlug ? sanitizeCloseFilenameSegment(options.orgSlug, '') : '';
  const packSegment = options.isGlobal ? 'global' : 'vn';
  const monthSegment = options.month && SAFE_MONTH_RE.test(options.month) ? options.month : '';
  const parts = [slugSegment, 'month-close-signoff', packSegment, monthSegment].filter(
    (part) => part.length > 0,
  );
  return sanitizeCloseReadinessCsvFilename(`${parts.join('-')}.csv`, 'month-close-signoff');
}

export function yearEndSignoffCsvFilename(options: {
  orgSlug?: string | undefined;
  year: number;
  fiscalYearEndMonth?: number | undefined;
  isGlobal?: boolean | undefined;
}): string {
  const slugSegment = options.orgSlug ? sanitizeCloseFilenameSegment(options.orgSlug, '') : '';
  const packSegment = options.isGlobal ? 'global' : 'vn';
  const safeYear = Number.isInteger(options.year) && options.year >= 2000 && options.year <= 2100 ? `fy${options.year}` : '';
  const rawFye = options.fiscalYearEndMonth !== undefined ? Math.trunc(options.fiscalYearEndMonth) : 12;
  const fyeSegment = rawFye >= 1 && rawFye <= 12 ? `fye${String(rawFye).padStart(2, '0')}` : 'fye12';
  const parts = [slugSegment, 'year-end-signoff', packSegment, safeYear, fyeSegment].filter(
    (part) => part.length > 0,
  );
  return sanitizeCloseReadinessCsvFilename(`${parts.join('-')}.csv`, 'year-end-signoff');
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
export function downloadCloseReadinessCsv(filename: string, csvContent: string): boolean {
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

  const safeFilename = sanitizeCloseReadinessCsvFilename(filename);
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
          }, CLOSE_READINESS_CSV_REVOKE_DELAY_MS);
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
