// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese-diacritic-insensitive multi-token search, source-type filter chips, exact decimal.js
// Debit/Credit balance summary, and formula-safe RFC 4180 CRLF UTF-8 BOM CSV export for General Journal (#12383).
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { JOURNAL_VOUCHER_SOURCE_TYPE } from './journal-voucher.ts';
import { OPENING_BALANCE_SOURCE } from './opening-balance.ts';
import { sanitizeDownloadFilename } from './save-file.ts';

export const JOURNAL_CSV_UTF8_BOM = '\uFEFF';
export const JOURNAL_CSV_REVOKE_DELAY_MS = 10_000;
export const JOURNAL_SEARCH_MAX_LENGTH = 200;

export const JOURNAL_PURCHASE_DOCUMENT_SOURCE = 'finance.purchase_document';
export const JOURNAL_CASH_VOUCHER_SOURCE = 'finance.cash_voucher';
export const JOURNAL_REVERSAL_SOURCE = 'reversal';

export const JOURNAL_SOURCE_FILTERS = [
  'all',
  'invoices',
  'vouchers',
  'manual',
  'opening',
  'reversals',
  'other',
] as const;
export type JournalSourceFilter = (typeof JOURNAL_SOURCE_FILTERS)[number];
export type JournalSourceCategory = Exclude<JournalSourceFilter, 'all'>;

export interface JournalEntryLineRecord {
  lineNo: number;
  accountCode: string;
  accountName: string;
  debit: string;
  credit: string;
}

export interface JournalEntryRecord {
  id: string;
  entryDate: string;
  description: string;
  sourceType: string;
  sourceId?: string | undefined;
  lines: readonly JournalEntryLineRecord[];
  reverses?: { id: string; entryDate: string } | null | undefined;
  reversedBy?: { id: string; entryDate: string } | null | undefined;
  pendingReversalId?: string | null | undefined;
  document?:
    | {
        id?: string | undefined;
        direction: 'purchase' | 'sale';
        series: string;
        number: string;
        issueDate?: string | undefined;
        partyName: string;
        voided?: boolean | undefined;
      }
    | null
    | undefined;
  voucher?:
    | {
        id?: string | undefined;
        type?: string | undefined;
        code: string;
        partyName?: string | null | undefined;
      }
    | null
    | undefined;
}

export interface JournalFilterState {
  query?: string | undefined;
  source?: JournalSourceFilter | undefined;
}

export type JournalSourceCounts = Record<JournalSourceFilter, number>;

export interface JournalSummary {
  entryCount: number;
  lineCount: number;
  totalDebit: string;
  totalCredit: string;
  difference: string;
  isBalanced: boolean;
}

export interface JournalCsvLabels {
  headers: {
    entryDate: string;
    reference: string;
    sourceType: string;
    status: string;
    description: string;
    accountCode: string;
    accountName: string;
    party: string;
    currency: string;
    debit: string;
    credit: string;
  };
  sourceTypes: Readonly<Record<JournalSourceCategory, string>>;
  status: {
    posted: string;
    reversal: string;
    reversed: string;
    reversalPending: string;
    voided: string;
  };
  partialRowLabel: string;
  partialNotice: string;
}

export interface BuildJournalCsvInput {
  entries: readonly JournalEntryRecord[];
  currency: string;
  isPartial: boolean;
  labels: JournalCsvLabels;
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
export function normalizeJournalSearchText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Caps raw search input to JOURNAL_SEARCH_MAX_LENGTH characters before normalizing into space-separated tokens.
 */
export function parseJournalSearchTokens(raw: string | undefined): string[] {
  const capped = (raw ?? '').slice(0, JOURNAL_SEARCH_MAX_LENGTH);
  const normalized = normalizeJournalSearchText(capped);
  return normalized ? normalized.split(' ') : [];
}

/**
 * Classifies a journal entry into its user-facing source category.
 */
export function classifyJournalSource(
  entry: Pick<JournalEntryRecord, 'sourceType' | 'reverses' | 'document' | 'voucher'>,
): JournalSourceCategory {
  if (entry.reverses != null || entry.sourceType === JOURNAL_REVERSAL_SOURCE) return 'reversals';
  if (entry.sourceType === OPENING_BALANCE_SOURCE) return 'opening';
  if (entry.sourceType === JOURNAL_PURCHASE_DOCUMENT_SOURCE || Boolean(entry.document)) return 'invoices';
  if (entry.sourceType === JOURNAL_CASH_VOUCHER_SOURCE || Boolean(entry.voucher)) return 'vouchers';
  if (entry.sourceType === JOURNAL_VOUCHER_SOURCE_TYPE) return 'manual';
  return 'other';
}

const MANUAL_VOUCHER_CODE_RE = /^(NVK\d+)\b/i;

function entryReference(
  entry: Pick<JournalEntryRecord, 'id' | 'sourceType' | 'description' | 'document' | 'voucher'>,
): string {
  if (entry.voucher?.code) return entry.voucher.code;
  if (entry.document) {
    return `${entry.document.series ? `${entry.document.series}-` : ''}${entry.document.number}`;
  }
  if (entry.sourceType === JOURNAL_VOUCHER_SOURCE_TYPE) {
    const match = MANUAL_VOUCHER_CODE_RE.exec(entry.description.trim());
    if (match?.[1]) return match[1].toUpperCase();
  }
  return entry.id;
}

function entryPartyName(entry: Pick<JournalEntryRecord, 'document' | 'voucher'>): string {
  return entry.document?.partyName ?? entry.voucher?.partyName ?? '';
}

function entryStatusLabel(
  entry: Pick<JournalEntryRecord, 'reverses' | 'reversedBy' | 'pendingReversalId' | 'document'>,
  labels: JournalCsvLabels['status'],
): string {
  if (entry.document?.voided) return labels.voided;
  if (entry.reverses != null) return labels.reversal;
  if (entry.reversedBy != null) return labels.reversed;
  if (entry.pendingReversalId) return labels.reversalPending;
  return labels.posted;
}

function buildEntrySearchHaystack(entry: JournalEntryRecord): string {
  const parts: string[] = [entry.description, entry.entryDate];
  if (entry.voucher?.code) parts.push(entry.voucher.code);
  if (entry.voucher?.partyName) parts.push(entry.voucher.partyName);
  if (entry.document) {
    if (entry.document.series) parts.push(entry.document.series);
    if (entry.document.number) parts.push(entry.document.number);
    if (entry.document.series && entry.document.number) {
      parts.push(`${entry.document.series}-${entry.document.number}`);
    }
    if (entry.document.partyName) parts.push(entry.document.partyName);
  }
  for (const line of entry.lines) {
    parts.push(line.accountCode, line.accountName);
  }
  return normalizeJournalSearchText(parts.join(' '));
}

function matchesEntryTokens(entry: JournalEntryRecord, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const haystack = buildEntrySearchHaystack(entry);
  return tokens.every((token) => haystack.includes(token));
}

/**
 * Counts loaded journal entries by source-type facet (optionally narrowed by the active search query).
 */
export function countJournalSources(
  entries: readonly JournalEntryRecord[],
  options: { query?: string | undefined } = {},
): JournalSourceCounts {
  const tokens = parseJournalSearchTokens(options.query);
  const counts: JournalSourceCounts = {
    all: 0,
    invoices: 0,
    vouchers: 0,
    manual: 0,
    opening: 0,
    reversals: 0,
    other: 0,
  };
  for (const entry of entries) {
    if (!matchesEntryTokens(entry, tokens)) continue;
    counts.all += 1;
    const category = classifyJournalSource(entry);
    counts[category] += 1;
  }
  return counts;
}

/**
 * Filters loaded journal entries by source-type chip and Vietnamese-diacritic-insensitive multi-token search
 * across description, account code/name, voucher code, invoice series/number, and party name.
 */
export function filterJournalEntries<T extends JournalEntryRecord>(
  entries: readonly T[],
  filters: JournalFilterState = {},
): T[] {
  const source = filters.source ?? 'all';
  const tokens = parseJournalSearchTokens(filters.query);

  return entries.filter((entry) => {
    if (source !== 'all' && classifyJournalSource(entry) !== source) return false;
    return matchesEntryTokens(entry, tokens);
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
 * Computes exact decimal.js KPI totals (entry count, line count, total Debit, total Credit, and balance status)
 * over filtered journal entries with zero JS floating-point arithmetic.
 */
export function summarizeJournalEntries(
  entries: readonly Pick<JournalEntryRecord, 'lines'>[],
): JournalSummary {
  let lineCount = 0;
  let totalDebit = new Decimal(0);
  let totalCredit = new Decimal(0);

  for (const entry of entries) {
    for (const line of entry.lines) {
      lineCount += 1;
      const debit = parseFiniteDecimal(line.debit);
      const credit = parseFiniteDecimal(line.credit);
      if (debit) totalDebit = totalDebit.plus(debit);
      if (credit) totalCredit = totalCredit.plus(credit);
    }
  }

  const diff = totalDebit.minus(totalCredit);
  return {
    entryCount: entries.length,
    lineCount,
    totalDebit: canonicalDecimalString(totalDebit),
    totalCredit: canonicalDecimalString(totalCredit),
    difference: canonicalDecimalString(diff.abs()),
    isBalanced: diff.isZero(),
  };
}

/**
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r) both raw at index 0
 * and when masked behind leading whitespace, C0/C1 control chars, or invisible Unicode format/filler chars.
 */
export function neutralizeJournalCsvFormula(raw: string): string {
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
export function escapeJournalCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeJournalCsvFormula(raw ?? '');
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats an amount as a canonical decimal.js string (zero JS float math).
 * Malformed or formula-like values (including leading '+' or masked payloads) fall back to
 * formula-neutralized RFC 4180 text escaping.
 */
export function formatJournalDecimalCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';

  const unmasked = raw.replace(LEADING_WHITESPACE_AND_INVISIBLE_RE, '');
  const hasInvisiblePrefix = unmasked !== raw.trimStart();
  const looksSignedNumeric =
    CANONICAL_DECIMAL_RE.test(trimmed) || UNSIGNED_OR_NEGATIVE_DECIMAL_RE.test(trimmed);

  if (
    hasInvisiblePrefix ||
    !looksSignedNumeric ||
    (FORMULA_INJECTION_PREFIX_RE.test(raw) && !raw.startsWith('-')) ||
    (FORMULA_INJECTION_PREFIX_RE.test(unmasked) && !unmasked.startsWith('-')) ||
    (raw !== trimmed && FORMULA_INJECTION_PREFIX_RE.test(raw))
  ) {
    return escapeJournalCsvCell(raw);
  }

  const dec = parseFiniteDecimal(trimmed);
  if (!dec) {
    return escapeJournalCsvCell(raw);
  }
  const canonical = canonicalDecimalString(dec);
  return CANONICAL_DECIMAL_RE.test(canonical) ? canonical : escapeJournalCsvCell(raw);
}

function normalizeCurrencyCode(raw: string): string {
  const code = raw.trim().toUpperCase();
  return ISO_CURRENCY_RE.test(code) ? code : 'VND';
}

/**
 * Builds a raw UTF-8 BOM (\uFEFF) RFC 4180 CRLF CSV export of filtered General Journal lines
 * with VN/Global header parity and an explicit disclosure row whenever `isPartial` is true.
 */
export function buildJournalCsv(input: BuildJournalCsvInput): string {
  const currency = normalizeCurrencyCode(input.currency);
  const h = input.labels.headers;
  const headerCells = [
    h.entryDate,
    h.reference,
    h.sourceType,
    h.status,
    h.description,
    h.accountCode,
    h.accountName,
    h.party,
    h.currency,
    h.debit,
    h.credit,
  ];

  const lines: string[] = [headerCells.map(escapeJournalCsvCell).join(',')];

  for (const entry of input.entries) {
    const ref = entryReference(entry);
    const sourceLabel = input.labels.sourceTypes[classifyJournalSource(entry)];
    const statusLabel = entryStatusLabel(entry, input.labels.status);
    const party = entryPartyName(entry);
    const orderedLines = [...entry.lines].sort((a, b) => a.lineNo - b.lineNo);

    for (const line of orderedLines) {
      const row = [
        escapeJournalCsvCell(entry.entryDate),
        escapeJournalCsvCell(ref),
        escapeJournalCsvCell(sourceLabel),
        escapeJournalCsvCell(statusLabel),
        escapeJournalCsvCell(entry.description),
        escapeJournalCsvCell(line.accountCode),
        escapeJournalCsvCell(line.accountName),
        escapeJournalCsvCell(party),
        escapeJournalCsvCell(currency),
        formatJournalDecimalCell(line.debit),
        formatJournalDecimalCell(line.credit),
      ];
      lines.push(row.join(','));
    }
  }

  if (input.isPartial) {
    // Place the partial disclosure notice in the description column so Debit and Credit remain blank for SUM().
    lines.push(
      [
        escapeJournalCsvCell(input.labels.partialRowLabel),
        escapeJournalCsvCell(''),
        escapeJournalCsvCell(''),
        escapeJournalCsvCell(''),
        escapeJournalCsvCell(input.labels.partialNotice),
        escapeJournalCsvCell(''),
        escapeJournalCsvCell(''),
        escapeJournalCsvCell(''),
        escapeJournalCsvCell(''),
        '',
        '',
      ].join(','),
    );
  }

  return `${JOURNAL_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function sanitizeJournalFilenameSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength = 48,
): string {
  const withoutInvisible = (raw ?? '').replace(INVISIBLE_FILENAME_CHARS_RE, '');
  const cleaned = normalizeJournalSearchText(withoutInvisible)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function sanitizeJournalCsvFilename(
  rawFilename: string,
  fallbackBase = 'journal',
): string {
  const withoutExt = rawFilename.trim().replace(/\.csv[\s\p{Cc}\p{Cf}]*$/iu, '');
  const base = sanitizeJournalFilenameSegment(withoutExt, fallbackBase, 120);
  return sanitizeDownloadFilename(`${base}.csv`);
}

export function journalCsvFilename(options: {
  orgSlug?: string | undefined;
  source?: JournalSourceFilter | undefined;
  from?: string | undefined;
  to?: string | undefined;
  partial?: boolean | undefined;
}): string {
  const slugSegment = options.orgSlug
    ? sanitizeJournalFilenameSegment(options.orgSlug, '')
    : '';
  const sourceSegment =
    options.source && options.source !== 'all'
      ? sanitizeJournalFilenameSegment(options.source, '', 16)
      : '';
  const fromSegment = options.from && SAFE_DATE_RE.test(options.from) ? options.from : '';
  const toSegment = options.to && SAFE_DATE_RE.test(options.to) ? options.to : '';
  const partialSegment = options.partial ? 'partial' : '';

  const parts = [
    slugSegment,
    'journal',
    sourceSegment,
    fromSegment,
    toSegment,
    partialSegment,
  ].filter((part) => part.length > 0);

  return sanitizeJournalCsvFilename(`${parts.join('-')}.csv`);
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
 * cleanup, revoking immediately and returning false if Blob creation, DOM append, or click fails.
 */
export function downloadJournalCsv(filename: string, csvContent: string): boolean {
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

  const safeFilename = sanitizeJournalCsvFilename(filename);
  let url: string | null = null;
  let anchor: HTMLAnchorElement | null = null;
  let clicked = false;
  let revokeScheduled = false;

  try {
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
    url = URL.createObjectURL(blob);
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
  } catch {
    return false;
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
    if (url !== null) {
      if (clicked) {
        try {
          if (typeof setTimeout === 'function') {
            const targetUrl = url;
            setTimeout(() => {
              revokeObjectUrlSafely(targetUrl);
            }, JOURNAL_CSV_REVOKE_DELAY_MS);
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
}
