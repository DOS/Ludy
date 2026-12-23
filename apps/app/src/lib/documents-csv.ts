// SPDX-License-Identifier: AGPL-3.0-only
// Pure filter, decimal.js summary, and formula-safe UTF-8 BOM RFC-4180 CSV export helpers
// for the All Documents register (/$slug/documents).
import type { z } from 'zod';
import type { zPurchaseDocument } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { sanitizeDownloadFilename } from './save-file.ts';
import { documentNumber, matchesDocument } from './search.ts';

export type RegisterDocument = z.infer<typeof zPurchaseDocument>;

export const DOCUMENTS_CSV_UTF8_BOM = '\uFEFF';

export const DOCUMENT_DIRECTION_FILTERS = ['all', 'purchase', 'sale'] as const;
export type DocumentDirectionFilter = (typeof DOCUMENT_DIRECTION_FILTERS)[number];

export const DOCUMENT_STATUS_FILTERS = ['all', 'recorded', 'voided', 'rerecorded'] as const;
export type DocumentStatusFilter = (typeof DOCUMENT_STATUS_FILTERS)[number];
export type DocumentDerivedStatus = 'recorded' | 'voided' | 'rerecorded';

export interface DocumentDirectionCounts {
  all: number;
  purchase: number;
  sale: number;
}

export interface DocumentsSummaryTotals {
  count: number;
  countedRows: number;
  voidedExcludedCount: number;
  subtotal: string;
  vatAmount: string;
  total: string;
}

export interface DocumentsCsvLabels {
  headers: {
    issueDate: string;
    dueDate: string;
    number: string;
    direction: string;
    party: string;
    subtotal: string;
    vat: string;
    total: string;
    currency: string;
    foreignTotal: string;
    foreignCurrency: string;
    exchangeRate: string;
    status: string;
    notes: string;
  };
  directions: Readonly<Record<'purchase' | 'sale', string>>;
  statuses: Readonly<Record<DocumentDerivedStatus, string>>;
  truncatedRowLabel: string;
  truncatedNotice: string;
}

export interface BuildDocumentsCsvInput {
  docs: readonly RegisterDocument[];
  currency: string;
  isTruncated: boolean;
  labels: DocumentsCsvLabels;
}

type DecimalInstance = InstanceType<typeof Decimal>;

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r]/;
// Leading ASCII whitespace, C0/C1 controls, or Unicode format/invisible chars spreadsheets may strip before evaluating a formula.
const LEADING_FORMULA_MASK_RE = /^[\s\p{Cc}\p{Cf}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0]+/u;
// Strict canonical decimal string (optional leading '-', no leading '+', no scientific notation or formula operators).
const CANONICAL_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
// Base-10 decimal syntax only (rejects hex/binary/octal/scientific inputs).
const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const NEGATIVE_ZERO_RE = /^-0+(?:\.0+)?$/;
const CSV_NEEDS_QUOTING_RE = /[",;\t\r\n]/;
const BLOB_REVOKE_DELAY_MS = 10_000;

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

export function deriveDocumentStatus(
  doc: Pick<RegisterDocument, 'voided' | 'replacesDocumentId'>,
): DocumentDerivedStatus {
  if (doc.voided) return 'voided';
  if (doc.replacesDocumentId) return 'rerecorded';
  return 'recorded';
}

export function summarizeDocumentDirections(
  docs: readonly Pick<RegisterDocument, 'direction'>[],
): DocumentDirectionCounts {
  let purchase = 0;
  let sale = 0;
  for (const doc of docs) {
    if (doc.direction === 'sale') sale += 1;
    else purchase += 1;
  }
  return { all: docs.length, purchase, sale };
}

export function filterDocuments<
  T extends Pick<
    RegisterDocument,
    'direction' | 'voided' | 'replacesDocumentId' | 'series' | 'number' | 'partyName' | 'issueDate'
  >,
>(
  docs: readonly T[],
  filters: {
    direction: DocumentDirectionFilter;
    status: DocumentStatusFilter;
    query: string;
  },
): T[] {
  const term = filters.query.trim();
  if (filters.direction === 'all' && filters.status === 'all' && term === '') {
    return [...docs];
  }
  return docs.filter((doc) => {
    if (filters.direction !== 'all' && doc.direction !== filters.direction) return false;
    if (filters.status !== 'all' && deriveDocumentStatus(doc) !== filters.status) return false;
    if (term !== '' && !matchesDocument(doc, term)) return false;
    return true;
  });
}

/**
 * Computes loaded filtered register totals strictly via decimal.js (zero JS float math).
 * Excludes voided rows by default (their entries were reversed and no longer count on the books)
 * unless `includeVoided` is explicitly requested (for example when inspecting the Voided filter).
 */
export function summarizeDocuments(
  docs: readonly Pick<RegisterDocument, 'subtotal' | 'vatAmount' | 'total' | 'voided'>[],
  options: { includeVoided?: boolean } = {},
): DocumentsSummaryTotals {
  const includeVoided = options.includeVoided === true;
  let subtotal = new Decimal(0);
  let vatAmount = new Decimal(0);
  let total = new Decimal(0);
  let countedRows = 0;
  let voidedExcludedCount = 0;

  for (const doc of docs) {
    if (!includeVoided && doc.voided) {
      voidedExcludedCount += 1;
      continue;
    }
    countedRows += 1;
    const sub = parseFiniteDecimal(doc.subtotal);
    const vat = parseFiniteDecimal(doc.vatAmount);
    const tot = parseFiniteDecimal(doc.total);
    if (sub !== null) subtotal = subtotal.plus(sub);
    if (vat !== null) vatAmount = vatAmount.plus(vat);
    if (tot !== null) total = total.plus(tot);
  }

  return {
    count: docs.length,
    countedRows,
    voidedExcludedCount,
    subtotal: toCanonicalDecimalString(subtotal),
    vatAmount: toCanonicalDecimalString(vatAmount),
    total: toCanonicalDecimalString(total),
  };
}

/**
 * Neutralizes spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`)
 * both raw and after leading ASCII whitespace, control, or Unicode invisible/format chars.
 */
export function neutralizeDocumentCsvText(raw: string): string {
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
export function escapeDocumentCsvTextCell(raw: string | null | undefined): string {
  const safe = neutralizeDocumentCsvText(raw ?? '');
  if (CSV_NEEDS_QUOTING_RE.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

/**
 * Formats a numeric amount as a canonical decimal string without JS float drift,
 * neutralizing any malformed or formula-like string as escaped text.
 */
export function formatDocumentCsvDecimalCell(raw: string | null | undefined): string {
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
    return escapeDocumentCsvTextCell(raw);
  }
  const parsed = parseFiniteDecimal(trimmed);
  if (parsed !== null) {
    const canonical = toCanonicalDecimalString(parsed);
    if (CANONICAL_DECIMAL_RE.test(canonical)) return canonical;
  }
  return escapeDocumentCsvTextCell(raw);
}

/**
 * Builds a formula-safe UTF-8 BOM RFC-4180 CRLF CSV of the filtered documents,
 * appending an explicit truncation disclosure row whenever `isTruncated` is true.
 */
export function buildDocumentsCsv(input: BuildDocumentsCsvInput): string {
  const currency = (input.currency || 'VND').trim().toUpperCase() || 'VND';
  const headerCells = [
    input.labels.headers.issueDate,
    input.labels.headers.dueDate,
    input.labels.headers.number,
    input.labels.headers.direction,
    input.labels.headers.party,
    input.labels.headers.subtotal,
    input.labels.headers.vat,
    input.labels.headers.total,
    input.labels.headers.currency,
    input.labels.headers.foreignTotal,
    input.labels.headers.foreignCurrency,
    input.labels.headers.exchangeRate,
    input.labels.headers.status,
    input.labels.headers.notes,
  ];
  const lines: string[] = [headerCells.map(escapeDocumentCsvTextCell).join(',')];

  for (const doc of input.docs) {
    const derivedStatus = deriveDocumentStatus(doc);
    const rowCells = [
      escapeDocumentCsvTextCell(doc.issueDate),
      escapeDocumentCsvTextCell(doc.dueDate ?? ''),
      escapeDocumentCsvTextCell(documentNumber(doc)),
      escapeDocumentCsvTextCell(input.labels.directions[doc.direction] ?? doc.direction),
      escapeDocumentCsvTextCell(doc.partyName),
      formatDocumentCsvDecimalCell(doc.subtotal),
      formatDocumentCsvDecimalCell(doc.vatAmount),
      formatDocumentCsvDecimalCell(doc.total),
      escapeDocumentCsvTextCell(currency),
      doc.foreign ? formatDocumentCsvDecimalCell(doc.foreign.total) : '',
      doc.foreign ? escapeDocumentCsvTextCell(doc.foreign.currency) : '',
      doc.foreign ? formatDocumentCsvDecimalCell(doc.foreign.rate) : '',
      escapeDocumentCsvTextCell(input.labels.statuses[derivedStatus] ?? derivedStatus),
      escapeDocumentCsvTextCell(doc.voided?.reason ?? ''),
    ];
    lines.push(rowCells.join(','));
  }

  if (input.isTruncated) {
    lines.push(
      [
        escapeDocumentCsvTextCell(input.labels.truncatedRowLabel),
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        escapeDocumentCsvTextCell(currency),
        '',
        '',
        '',
        '',
        escapeDocumentCsvTextCell(input.labels.truncatedNotice),
      ].join(','),
    );
  }

  return `${DOCUMENTS_CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

export function sanitizeDocumentsCsvSegment(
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

export function sanitizeDocumentsCsvFilename(
  rawFilename: string,
  fallbackBase = 'documents-export',
): string {
  const stripped = rawFilename.trim().replace(/\.csv[\s\p{Cc}\p{Cf}]*$/iu, '');
  const slugged = sanitizeDocumentsCsvSegment(stripped, fallbackBase, 120);
  return sanitizeDownloadFilename(`${slugged}.csv`);
}

export function documentsCsvFilename(options: {
  todayIso: string;
  direction?: DocumentDirectionFilter | undefined;
  status?: DocumentStatusFilter | undefined;
  orgSlug?: string | undefined;
}): string {
  const slugSegment = options.orgSlug ? sanitizeDocumentsCsvSegment(options.orgSlug, '') : '';
  const dateSegment = /^\d{4}-\d{2}-\d{2}$/.test(options.todayIso) ? options.todayIso : 'export';
  const suffixes: string[] = [];
  if (options.direction && options.direction !== 'all') suffixes.push(options.direction);
  if (options.status && options.status !== 'all') suffixes.push(options.status);
  const filterSuffix = suffixes.length > 0 ? `-${suffixes.join('-')}` : '';
  const prefix = slugSegment ? `${slugSegment}-` : '';
  return sanitizeDocumentsCsvFilename(`${prefix}documents${filterSuffix}-${dateSegment}.csv`);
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

export function downloadDocumentsCsv(filename: string, csvContent: string): boolean {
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

  const safeFilename = sanitizeDocumentsCsvFilename(filename);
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
