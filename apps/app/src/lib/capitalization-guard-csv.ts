// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic search, decimal.js exposure sort, filtered risk subtotal, and formula-safe
// UTF-8 BOM RFC 4180 CRLF Audit Workpaper CSV export helpers for the Capitalization Guard panel.
// All monetary arithmetic and sorting run exclusively through decimal.js and CURRENCY_MINOR_UNITS.
import {
  CURRENCY_MINOR_UNITS,
  type CapitalizationGuardCandidate,
  type CapitalizationGuardReport,
  type CapitalizationSeverity,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { sanitizeDownloadFilename } from './save-file.ts';

export const CAPITALIZATION_GUARD_CSV_UTF8_BOM = '\uFEFF';
export const CAPITALIZATION_GUARD_CSV_REVOKE_DELAY_MS = 1000;

export const CAPITALIZATION_GUARD_SORT_ORDERS = [
  'exposure_desc',
  'entry_date_desc',
  'entry_date_asc',
] as const;
export type CapitalizationGuardSortOrder = (typeof CAPITALIZATION_GUARD_SORT_ORDERS)[number];

export type CapitalizationGuardSeverityFilter = 'all' | CapitalizationSeverity;

const SAFE_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r\n]/;
// Strip standard whitespace plus invisible Unicode format/control/filler characters
// before testing for spreadsheet formula triggers (=, +, -, @, \t, \r, \n).
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cf}\p{Cc}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;

export interface CapitalizationFilteredRiskTotals {
  readonly bookCurrency: string;
  readonly bookMinorUnits: number;
  readonly filteredCount: number;
  readonly totalCount: number;
  readonly filteredHighCount: number;
  readonly filteredMediumCount: number;
  readonly filteredRiskTotal: string;
  readonly filteredReclassificationTotal: string;
  readonly filteredHighRiskTotal: string;
  readonly filteredMediumRiskTotal: string;
  readonly reportRiskTotal: string;
  readonly shareOfTotalPercent: string;
}

export interface CapitalizationGuardCsvLabels {
  readonly headers: {
    readonly entryDate: string;
    readonly documentRef: string;
    readonly party: string;
    readonly expenseAccount: string;
    readonly suggestedAssetAccount: string;
    readonly description: string;
    readonly severity: string;
    readonly verdict: string;
    readonly classificationSource: string;
    readonly usefulLifeMonths: string;
    readonly currency: string;
    readonly netAmount: string;
    readonly reclassificationAmount: string;
    readonly policyRef: string;
    readonly proposalStatus: string;
    readonly reason: string;
  };
  readonly sources: {
    readonly ai: string;
    readonly deterministic: string;
  };
  readonly summaryRows: {
    readonly filteredSubtotal: string;
    readonly totalReportRisk: string;
    readonly truncatedWarning?: string | undefined;
  };
  readonly severityLabel: (severity: CapitalizationSeverity) => string;
  readonly verdictLabel: (candidate: CapitalizationGuardCandidate) => string;
  readonly policyRefLabel: (candidate: CapitalizationGuardCandidate) => string;
  readonly proposalStatusLabel: (candidate: CapitalizationGuardCandidate) => string;
}

export interface BuildCapitalizationGuardCsvInput {
  readonly report: Pick<CapitalizationGuardReport, 'fromDate' | 'toDate' | 'summary'>;
  readonly candidates: readonly CapitalizationGuardCandidate[];
  readonly totals: CapitalizationFilteredRiskTotals;
  readonly bookCurrency: string;
  readonly journalLineLabel?: ((lineNo: number) => string) | undefined;
  readonly labels: CapitalizationGuardCsvLabels;
}

/**
 * Returns ISO 4217 minor units for a currency code via CURRENCY_MINOR_UNITS
 * (defaults to 0 for empty/VND, 2 for unlisted ISO codes).
 */
export function capitalizationCurrencyMinorUnits(currency?: string | null): number {
  const code = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
  if (!code) return 0;
  return Object.hasOwn(CURRENCY_MINOR_UNITS, code) ? CURRENCY_MINOR_UNITS[code]! : 2;
}

/**
 * Parses a strict finite decimal string via decimal.js (never JS Number/parseFloat).
 */
export function parseCapitalizationDecimal(raw: string | null | undefined): DecimalValue | null {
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

function canonicalDecimal(dec: DecimalValue): string {
  if (dec.isZero()) return '0';
  const fixed = dec.toFixed();
  return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
}

/**
 * Normalizes text for case- and Vietnamese-diacritic-insensitive live search.
 */
export function normalizeCapitalizationSearchText(raw: string | null | undefined): string {
  return (raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Formats the display/search/export document reference without exposing raw UUIDs.
 */
export function resolveCapitalizationDocRef(
  candidate: Pick<CapitalizationGuardCandidate, 'invoiceSeries' | 'invoiceNumber' | 'lineNo'>,
  journalLineFallback?: string,
): string {
  const num = candidate.invoiceNumber?.trim() ?? '';
  if (num !== '') {
    const series = candidate.invoiceSeries?.trim() ?? '';
    return series !== '' ? `${series}-${num}` : num;
  }
  return journalLineFallback ?? `#${candidate.lineNo}`;
}

/**
 * Filters capitalization guard candidates by severity and live search query across
 * description, account codes, document reference, and party name.
 */
export function filterCapitalizationCandidates(
  candidates: readonly CapitalizationGuardCandidate[],
  options: {
    readonly severity: CapitalizationGuardSeverityFilter;
    readonly query?: string | null | undefined;
    readonly journalLineLabel?: ((lineNo: number) => string) | undefined;
  },
): readonly CapitalizationGuardCandidate[] {
  const bySeverity =
    options.severity === 'all'
      ? candidates
      : candidates.filter((candidate) => candidate.severity === options.severity);

  const normalizedQuery = normalizeCapitalizationSearchText(options.query);
  if (normalizedQuery === '') return bySeverity;
  const tokens = normalizedQuery.split(' ').filter((token) => token.length > 0);
  if (tokens.length === 0) return bySeverity;

  return bySeverity.filter((candidate) => {
    const docRef = resolveCapitalizationDocRef(
      candidate,
      options.journalLineLabel ? options.journalLineLabel(candidate.lineNo) : undefined,
    );
    const haystack = normalizeCapitalizationSearchText(
      [
        candidate.description,
        candidate.sanitizedDescription,
        candidate.accountCode,
        candidate.reclassificationProposal.originalExpenseAccount,
        candidate.reclassificationProposal.suggestedAssetAccount,
        candidate.invoiceSeries ?? '',
        candidate.invoiceNumber ?? '',
        docRef,
        candidate.partyName ?? '',
      ].join(' '),
    );
    return tokens.every((token) => haystack.includes(token));
  });
}

function severityRank(severity: CapitalizationSeverity): number {
  return severity === 'high' ? 0 : 1;
}

/**
 * Deterministic comparator using exact decimal.js monetary comparison (zero JS float math).
 */
export function compareCapitalizationCandidates(
  a: CapitalizationGuardCandidate,
  b: CapitalizationGuardCandidate,
  sortOrder: CapitalizationGuardSortOrder,
): number {
  const amountA = parseCapitalizationDecimal(a.netAmount) ?? new Decimal(0);
  const amountB = parseCapitalizationDecimal(b.netAmount) ?? new Decimal(0);

  if (sortOrder === 'exposure_desc') {
    const amountDiff = amountB.comparedTo(amountA);
    if (amountDiff !== 0) return amountDiff;
    const sevDiff = severityRank(a.severity) - severityRank(b.severity);
    if (sevDiff !== 0) return sevDiff;
    const dateDiff = b.entryDate.localeCompare(a.entryDate);
    if (dateDiff !== 0) return dateDiff;
    return a.candidateKey.localeCompare(b.candidateKey);
  }

  if (sortOrder === 'entry_date_desc') {
    const dateDiff = b.entryDate.localeCompare(a.entryDate);
    if (dateDiff !== 0) return dateDiff;
    const amountDiff = amountB.comparedTo(amountA);
    if (amountDiff !== 0) return amountDiff;
    return a.candidateKey.localeCompare(b.candidateKey);
  }

  const dateDiff = a.entryDate.localeCompare(b.entryDate);
  if (dateDiff !== 0) return dateDiff;
  const amountDiff = amountB.comparedTo(amountA);
  if (amountDiff !== 0) return amountDiff;
  return a.candidateKey.localeCompare(b.candidateKey);
}

/**
 * Returns a deterministically sorted copy of the capitalization candidates.
 * Pre-parses monetary strings once via decimal.js (O(N) Schwartzian transform).
 */
export function sortCapitalizationCandidates(
  candidates: readonly CapitalizationGuardCandidate[],
  sortOrder: CapitalizationGuardSortOrder,
): readonly CapitalizationGuardCandidate[] {
  const mapped = candidates.map((candidate) => ({
    candidate,
    amount: parseCapitalizationDecimal(candidate.netAmount) ?? new Decimal(0),
  }));
  mapped.sort((a, b) => {
    if (sortOrder === 'exposure_desc') {
      const amountDiff = b.amount.comparedTo(a.amount);
      if (amountDiff !== 0) return amountDiff;
      const sevDiff = severityRank(a.candidate.severity) - severityRank(b.candidate.severity);
      if (sevDiff !== 0) return sevDiff;
      const dateDiff = b.candidate.entryDate.localeCompare(a.candidate.entryDate);
      if (dateDiff !== 0) return dateDiff;
      return a.candidate.candidateKey.localeCompare(b.candidate.candidateKey);
    }

    if (sortOrder === 'entry_date_desc') {
      const dateDiff = b.candidate.entryDate.localeCompare(a.candidate.entryDate);
      if (dateDiff !== 0) return dateDiff;
      const amountDiff = b.amount.comparedTo(a.amount);
      if (amountDiff !== 0) return amountDiff;
      return a.candidate.candidateKey.localeCompare(b.candidate.candidateKey);
    }

    const dateDiff = a.candidate.entryDate.localeCompare(b.candidate.entryDate);
    if (dateDiff !== 0) return dateDiff;
    const amountDiff = b.amount.comparedTo(a.amount);
    if (amountDiff !== 0) return amountDiff;
    return a.candidate.candidateKey.localeCompare(b.candidate.candidateKey);
  });
  return mapped.map((item) => item.candidate);
}

/**
 * Runs deterministic severity filter, live search, and decimal.js sort in one pure pass.
 */
export function selectCapitalizationCandidates(
  candidates: readonly CapitalizationGuardCandidate[],
  options: {
    readonly severity: CapitalizationGuardSeverityFilter;
    readonly query?: string | null | undefined;
    readonly sortOrder: CapitalizationGuardSortOrder;
    readonly journalLineLabel?: ((lineNo: number) => string) | undefined;
  },
): readonly CapitalizationGuardCandidate[] {
  const filtered = filterCapitalizationCandidates(candidates, options);
  return sortCapitalizationCandidates(filtered, options.sortOrder);
}

/**
 * Computes exact decimal.js filtered risk subtotals and share of total report exposure.
 */
export function computeCapitalizationFilteredRiskTotals(options: {
  readonly allCandidates: readonly CapitalizationGuardCandidate[];
  readonly visibleCandidates: readonly CapitalizationGuardCandidate[];
  readonly reportTotalAtRisk?: string | null | undefined;
  readonly bookCurrency?: string | null | undefined;
}): CapitalizationFilteredRiskTotals {
  const bookCurrency =
    typeof options.bookCurrency === 'string' && options.bookCurrency.trim() !== ''
      ? options.bookCurrency.trim().toUpperCase()
      : 'VND';
  const bookMinorUnits = capitalizationCurrencyMinorUnits(bookCurrency);

  let filteredRisk = new Decimal(0);
  let filteredReclass = new Decimal(0);
  let filteredHighRisk = new Decimal(0);
  let filteredMediumRisk = new Decimal(0);
  let filteredHighCount = 0;
  let filteredMediumCount = 0;

  for (const candidate of options.visibleCandidates) {
    const net = parseCapitalizationDecimal(candidate.netAmount) ?? new Decimal(0);
    const reclass =
      parseCapitalizationDecimal(candidate.reclassificationProposal.amount) ?? new Decimal(0);
    filteredRisk = filteredRisk.plus(net);
    filteredReclass = filteredReclass.plus(reclass);
    if (candidate.severity === 'high') {
      filteredHighCount += 1;
      filteredHighRisk = filteredHighRisk.plus(net);
    } else {
      filteredMediumCount += 1;
      filteredMediumRisk = filteredMediumRisk.plus(net);
    }
  }

  let allRisk = new Decimal(0);
  for (const candidate of options.allCandidates) {
    allRisk = allRisk.plus(parseCapitalizationDecimal(candidate.netAmount) ?? new Decimal(0));
  }
  const reportRisk = parseCapitalizationDecimal(options.reportTotalAtRisk) ?? allRisk;

  const shareOfTotalPercent = reportRisk.greaterThan(0)
    ? canonicalDecimal(
        filteredRisk
          .times(100)
          .dividedBy(reportRisk)
          .toDecimalPlaces(1, Decimal.ROUND_HALF_UP),
      )
    : '0';

  return {
    bookCurrency,
    bookMinorUnits,
    filteredCount: options.visibleCandidates.length,
    totalCount: options.allCandidates.length,
    filteredHighCount,
    filteredMediumCount,
    filteredRiskTotal: canonicalDecimal(filteredRisk),
    filteredReclassificationTotal: canonicalDecimal(filteredReclass),
    filteredHighRiskTotal: canonicalDecimal(filteredHighRisk),
    filteredMediumRiskTotal: canonicalDecimal(filteredMediumRisk),
    reportRiskTotal: canonicalDecimal(reportRisk),
    shareOfTotalPercent,
  };
}

/**
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r, \n) both at index 0
 * and after leading whitespace or invisible Unicode format/control/zero-width/filler characters.
 */
export function neutralizeCapitalizationCsvFormula(raw: string): string {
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
 * Neutralizes formula payloads and quotes every text cell per RFC 4180.
 */
export function escapeCapitalizationCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeCapitalizationCsvFormula(raw ?? '');
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats a monetary decimal string to at least the organization's ISO 4217 minor units via decimal.js,
 * while preserving extra sub-unit ledger decimals (e.g. VND 42500000.40) so exported rows always tie out
 * exactly to the filtered and report subtotals without rounding drift.
 * Non-numeric or formula-like values fall back to formula-neutralized RFC 4180 escaping.
 */
export function formatCapitalizationCsvMoneyCell(
  raw: string | null | undefined,
  minorUnits: number,
): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  const dec = parseCapitalizationDecimal(trimmed);
  if (!dec) {
    return escapeCapitalizationCsvCell(raw);
  }
  const minScale = Number.isInteger(minorUnits) && minorUnits >= 0 ? minorUnits : 0;
  if (dec.isZero()) {
    return new Decimal(0).toFixed(minScale);
  }
  const exactScale = Math.max(minScale, dec.decimalPlaces());
  const formatted = dec.toFixed(exactScale);
  return SAFE_SIGNED_DECIMAL_RE.test(formatted) ? formatted : escapeCapitalizationCsvCell(raw);
}

/**
 * Builds a formula-safe UTF-8 BOM (\uFEFF) RFC 4180 CRLF Audit Workpaper CSV matching
 * the live filtered and sorted capitalization guard lines plus decimal.js risk subtotals.
 */
export function buildCapitalizationGuardCsv(input: BuildCapitalizationGuardCsvInput): string {
  const { labels, totals } = input;
  const bookCurrency =
    input.bookCurrency.trim().toUpperCase() || totals.bookCurrency || 'VND';
  const minorUnits = capitalizationCurrencyMinorUnits(bookCurrency);

  const headerCells = [
    labels.headers.entryDate,
    labels.headers.documentRef,
    labels.headers.party,
    labels.headers.expenseAccount,
    labels.headers.suggestedAssetAccount,
    labels.headers.description,
    labels.headers.severity,
    labels.headers.verdict,
    labels.headers.classificationSource,
    labels.headers.usefulLifeMonths,
    labels.headers.currency,
    labels.headers.netAmount,
    labels.headers.reclassificationAmount,
    labels.headers.policyRef,
    labels.headers.proposalStatus,
    labels.headers.reason,
  ];

  const lines: string[] = [headerCells.map(escapeCapitalizationCsvCell).join(',')];

  for (const candidate of input.candidates) {
    const docRef = resolveCapitalizationDocRef(
      candidate,
      input.journalLineLabel ? input.journalLineLabel(candidate.lineNo) : undefined,
    );
    const monthsCell =
      candidate.classification.usefulLifeMonths !== null &&
      Number.isInteger(candidate.classification.usefulLifeMonths) &&
      candidate.classification.usefulLifeMonths > 0
        ? String(candidate.classification.usefulLifeMonths)
        : '';

    const rowCells = [
      escapeCapitalizationCsvCell(candidate.entryDate),
      escapeCapitalizationCsvCell(docRef),
      escapeCapitalizationCsvCell(candidate.partyName ?? ''),
      escapeCapitalizationCsvCell(candidate.accountCode),
      escapeCapitalizationCsvCell(candidate.reclassificationProposal.suggestedAssetAccount),
      escapeCapitalizationCsvCell(candidate.description),
      escapeCapitalizationCsvCell(labels.severityLabel(candidate.severity)),
      escapeCapitalizationCsvCell(labels.verdictLabel(candidate)),
      escapeCapitalizationCsvCell(labels.sources[candidate.classification.source]),
      monthsCell,
      escapeCapitalizationCsvCell(bookCurrency),
      formatCapitalizationCsvMoneyCell(candidate.netAmount, minorUnits),
      formatCapitalizationCsvMoneyCell(candidate.reclassificationProposal.amount, minorUnits),
      escapeCapitalizationCsvCell(labels.policyRefLabel(candidate)),
      escapeCapitalizationCsvCell(labels.proposalStatusLabel(candidate)),
      escapeCapitalizationCsvCell(candidate.classification.reason),
    ];
    lines.push(rowCells.join(','));
  }

  // Summary subtotal rows aligned to the exact 16-column grid for clean Excel / Sheets tie-out.
  lines.push(
    [
      escapeCapitalizationCsvCell(labels.summaryRows.filteredSubtotal),
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      escapeCapitalizationCsvCell(bookCurrency),
      formatCapitalizationCsvMoneyCell(totals.filteredRiskTotal, minorUnits),
      formatCapitalizationCsvMoneyCell(totals.filteredReclassificationTotal, minorUnits),
      '',
      '',
      '',
    ].join(','),
  );

  lines.push(
    [
      escapeCapitalizationCsvCell(labels.summaryRows.totalReportRisk),
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      escapeCapitalizationCsvCell(bookCurrency),
      formatCapitalizationCsvMoneyCell(totals.reportRiskTotal, minorUnits),
      '',
      '',
      '',
      '',
    ].join(','),
  );

  if (input.report.summary.truncated && labels.summaryRows.truncatedWarning) {
    lines.push(
      [
        escapeCapitalizationCsvCell(labels.summaryRows.truncatedWarning),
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
        '',
        '',
        '',
        '',
        '',
      ].join(','),
    );
  }

  return `${CAPITALIZATION_GUARD_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

function sanitizeFilenameSegment(raw: string | null | undefined, maxLength = 48): string {
  const withoutInvisible = (raw ?? '').replace(INVISIBLE_FILENAME_CHARS_RE, '');
  return withoutInvisible
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
}

export function sanitizeCapitalizationCsvFilename(
  rawFilename: string,
  fallbackBase = 'capitalization-guard-workpaper',
): string {
  const withoutExt = rawFilename.replace(/\.csv[\s\p{Cc}\p{Cf}]*$/iu, '');
  const base = sanitizeFilenameSegment(withoutExt, 120) || fallbackBase;
  return sanitizeDownloadFilename(`${base}.csv`);
}

export function capitalizationGuardCsvFilename(options: {
  readonly orgSlug?: string | undefined;
  readonly fromDate?: string | undefined;
  readonly toDate?: string | undefined;
  readonly severity?: CapitalizationGuardSeverityFilter | undefined;
  readonly partial?: boolean | undefined;
}): string {
  const slugSegment = options.orgSlug ? sanitizeFilenameSegment(options.orgSlug) : '';
  const fromSegment = options.fromDate && SAFE_DATE_RE.test(options.fromDate) ? options.fromDate : '';
  const toSegment = options.toDate && SAFE_DATE_RE.test(options.toDate) ? options.toDate : '';
  const dateRange =
    fromSegment && toSegment
      ? `${fromSegment}-to-${toSegment}`
      : fromSegment || toSegment;
  const severitySegment =
    options.severity && options.severity !== 'all' ? options.severity : '';
  const partialSegment = options.partial ? 'partial' : '';
  const parts = [
    slugSegment,
    'capitalization-guard-workpaper',
    dateRange,
    severitySegment,
    partialSegment,
  ].filter((part) => part.length > 0);
  return sanitizeCapitalizationCsvFilename(
    `${parts.join('-')}.csv`,
    'capitalization-guard-workpaper',
  );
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
export function downloadCapitalizationGuardCsv(filename: string, csvContent: string): boolean {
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

  const safeFilename = sanitizeCapitalizationCsvFilename(filename);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  let url: string | null = null;
  let anchor: HTMLAnchorElement | null = null;
  let clicked = false;
  let revokeScheduled = false;

  try {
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
            const urlToRevoke = url;
            setTimeout(() => {
              revokeObjectUrlSafely(urlToRevoke);
            }, CAPITALIZATION_GUARD_CSV_REVOKE_DELAY_MS);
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
