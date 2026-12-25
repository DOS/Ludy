// SPDX-License-Identifier: AGPL-3.0-only
// Formula-safe UTF-8 BOM RFC 4180 CRLF CSV export helpers for the Accounting Risk Control &
// Internal Controls Hub (#12644): exports active-period exceptions for Global packs (duplicate
// supplier invoices, stale pending proposals, and unusual posted entries) and Vietnam packs
// (also including high-value purchases missing supplier tax code), with spreadsheet formula
// neutralization (=, +, -, @, control/whitespace/invisible Unicode prefixes), exact decimal.js
// formatting, explicit truncation disclosure rows, filename sanitization, and deferred Blob URL
// cleanup.
import type {
  FinanceRiskControlSummary,
  FinanceUnusualEntries,
  RiskControlSeverity,
  UnusualEntryHit,
  UnusualEntryRule,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { sanitizeDownloadFilename } from './save-file.ts';
import { accountText } from './unusual-entries.ts';

export const RISK_CONTROL_CSV_UTF8_BOM = '\uFEFF';
export const RISK_CONTROL_CSV_REVOKE_DELAY_MS = 1000;

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r\n]/;
// Strip standard whitespace plus C0/C1 controls and invisible Unicode format/filler characters
// before testing for spreadsheet formula triggers (=, +, -, @, \t, \r, \n).
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cf}\p{Cc}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0]+/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;
const SAFE_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const SAFE_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const RAW_UUID_RE =
  /^(?:(?:party|doc|voucher|entry):)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RiskControlCsvLabels {
  headers: {
    period: string;
    category: string;
    severity: string;
    reference: string;
    date: string;
    counterparty: string;
    amount: string;
    currency: string;
    details: string;
  };
  categories: {
    duplicateInvoice: string;
    missingTaxCode: string;
    staleProposal: string;
    unusualEntry: string;
    truncationNotice: string;
  };
  severities: Readonly<Record<RiskControlSeverity, string>>;
  unusualRules: Readonly<Record<UnusualEntryRule, string>>;
  duplicateDetail: (count: number, hasMissingFx: boolean) => string;
  missingTaxCodeDetail: (options: {
    missingExchangeRate: boolean;
    bookEquivalent: string | null;
    bookCurrency: string;
    docCurrency: string;
  }) => string;
  staleProposalDetail: (ageDays: number) => string;
  unusualEntryDetail: (hit: UnusualEntryHit) => string;
  truncationInvoicesDetail: (scanned: number, total: number) => string;
  truncationProposalsDetail: (scanned: number, total: number) => string;
  truncationUnusualDetail: (shown: number, total: number) => string;
  unusualMonthInProgressDetail?: ((month: string) => string) | undefined;
}

export interface BuildRiskControlCsvInput {
  summary: FinanceRiskControlSummary;
  unusualEntries?: FinanceUnusualEntries | null | undefined;
  unusualEntriesMonthInProgress?: boolean | undefined;
  bookCurrency: string;
  isGlobalPack: boolean;
  labels: RiskControlCsvLabels;
}

function parseFiniteDecimal(raw: string | null | undefined): DecimalValue | null {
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

function canonicalDecimalString(dec: DecimalValue): string {
  return dec.isZero() ? '0' : dec.toFixed();
}

function sanitizeDisplayText(raw: string | null | undefined, fallback = ''): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || RAW_UUID_RE.test(trimmed)) return fallback;
  return trimmed;
}

function extractIsoDate(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  return match ? match[1]! : trimmed;
}

/**
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r, \n) both at index 0
 * and after leading whitespace or invisible Unicode control/format/filler characters.
 */
export function neutralizeRiskControlCsvFormula(raw: string): string {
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
export function escapeRiskControlCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeRiskControlCsvFormula(raw ?? '');
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats an amount as a canonical decimal.js string (zero JS float math).
 * Non-numeric or formula-like values fall back to formula-neutralized RFC 4180 escaping.
 */
export function formatRiskControlDecimalCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  const dec = parseFiniteDecimal(trimmed);
  if (!dec) {
    return escapeRiskControlCsvCell(raw);
  }
  const canonical = canonicalDecimalString(dec);
  return SAFE_SIGNED_DECIMAL_RE.test(canonical) ? canonical : escapeRiskControlCsvCell(raw);
}

/**
 * Counts exportable exception rows for the active pack (excluding truncation disclosure rows).
 */
export function countRiskControlCsvExceptions(input: {
  summary: FinanceRiskControlSummary | null | undefined;
  unusualEntries?: FinanceUnusualEntries | null | undefined;
  isGlobalPack: boolean;
}): number {
  const { summary, unusualEntries, isGlobalPack } = input;
  if (!summary) return 0;
  const duplicateCount = summary.duplicateInvoices.length;
  const missingTaxCodeCount = isGlobalPack ? 0 : summary.highValueMissingTaxCode.length;
  const staleProposalCount = summary.stalePendingProposals.length;
  const unusualCount = unusualEntries ? unusualEntries.hits.length : 0;
  return duplicateCount + missingTaxCodeCount + staleProposalCount + unusualCount;
}

/**
 * Builds a formula-safe UTF-8 BOM (\uFEFF) RFC 4180 CRLF CSV exception register for the active
 * accounting period and localization pack.
 * - Global pack: Duplicate Supplier Invoices + Stale Pending Proposals + Unusual Posted Entries.
 * - Vietnam pack: also includes High-Value Purchases Missing Tax Code (MST).
 */
export function buildRiskControlExceptionsCsv(input: BuildRiskControlCsvInput): string {
  const { summary, unusualEntries, isGlobalPack, labels } = input;
  const bookCurrency = (input.bookCurrency || 'VND').trim().toUpperCase() || 'VND';
  const period = summary.month;

  const headerCells = [
    labels.headers.period,
    labels.headers.category,
    labels.headers.severity,
    labels.headers.reference,
    labels.headers.date,
    labels.headers.counterparty,
    labels.headers.amount,
    labels.headers.currency,
    labels.headers.details,
  ];
  const lines: string[] = [headerCells.map(escapeRiskControlCsvCell).join(',')];

  for (const group of summary.duplicateInvoices) {
    lines.push(
      [
        escapeRiskControlCsvCell(period),
        escapeRiskControlCsvCell(labels.categories.duplicateInvoice),
        escapeRiskControlCsvCell(labels.severities[group.severity]),
        escapeRiskControlCsvCell(sanitizeDisplayText(group.invoiceNumberDisplay)),
        escapeRiskControlCsvCell(group.latestInvoiceDate),
        escapeRiskControlCsvCell(sanitizeDisplayText(group.partyName)),
        formatRiskControlDecimalCell(group.totalAmount),
        escapeRiskControlCsvCell(bookCurrency),
        escapeRiskControlCsvCell(labels.duplicateDetail(group.count, group.hasMissingExchangeRate)),
      ].join(','),
    );
  }

  if (!isGlobalPack) {
    for (const item of summary.highValueMissingTaxCode) {
      const docCurrency = item.currency.trim().toUpperCase() || bookCurrency;
      const isForeign = docCurrency !== bookCurrency;
      const amountRaw = isForeign ? (item.foreignTotal ?? item.total) : item.total;
      const parsedBookEquiv =
        isForeign && !item.missingExchangeRate && item.totalVnd !== null
          ? parseFiniteDecimal(item.totalVnd)
          : null;
      const bookEquivalent = parsedBookEquiv !== null ? canonicalDecimalString(parsedBookEquiv) : null;
      lines.push(
        [
          escapeRiskControlCsvCell(period),
          escapeRiskControlCsvCell(labels.categories.missingTaxCode),
          escapeRiskControlCsvCell(labels.severities[item.severity]),
          escapeRiskControlCsvCell(sanitizeDisplayText(item.invoiceNumber)),
          escapeRiskControlCsvCell(item.invoiceDate),
          escapeRiskControlCsvCell(sanitizeDisplayText(item.partyName)),
          formatRiskControlDecimalCell(amountRaw),
          escapeRiskControlCsvCell(docCurrency),
          escapeRiskControlCsvCell(
            labels.missingTaxCodeDetail({
              missingExchangeRate: item.missingExchangeRate,
              bookEquivalent,
              bookCurrency,
              docCurrency,
            }),
          ),
        ].join(','),
      );
    }
  }

  for (const proposal of summary.stalePendingProposals) {
    lines.push(
      [
        escapeRiskControlCsvCell(period),
        escapeRiskControlCsvCell(labels.categories.staleProposal),
        escapeRiskControlCsvCell(labels.severities[proposal.severity]),
        escapeRiskControlCsvCell(sanitizeDisplayText(proposal.command)),
        escapeRiskControlCsvCell(extractIsoDate(proposal.createdAt)),
        escapeRiskControlCsvCell(sanitizeDisplayText(proposal.title)),
        '',
        escapeRiskControlCsvCell(bookCurrency),
        escapeRiskControlCsvCell(labels.staleProposalDetail(proposal.ageDays)),
      ].join(','),
    );
  }

  if (unusualEntries) {
    for (const hit of unusualEntries.hits) {
      const refCandidate =
        sanitizeDisplayText(hit.invoiceNumber) ||
        sanitizeDisplayText(accountText(hit)) ||
        labels.unusualRules[hit.rule];
      const partyOrDesc =
        sanitizeDisplayText(hit.partyName) || sanitizeDisplayText(hit.description);
      const hitSeverity: RiskControlSeverity =
        hit.rule === 'duplicate_invoice' || hit.rule === 'control_manual' ? 'high' : 'medium';
      lines.push(
        [
          escapeRiskControlCsvCell(unusualEntries.month || period),
          escapeRiskControlCsvCell(labels.categories.unusualEntry),
          escapeRiskControlCsvCell(labels.severities[hitSeverity]),
          escapeRiskControlCsvCell(refCandidate),
          escapeRiskControlCsvCell(hit.entryDate),
          escapeRiskControlCsvCell(partyOrDesc),
          formatRiskControlDecimalCell(hit.amount),
          escapeRiskControlCsvCell(bookCurrency),
          escapeRiskControlCsvCell(labels.unusualEntryDetail(hit)),
        ].join(','),
      );
    }
  }

  if (summary.purchaseInvoicesTruncated) {
    lines.push(
      [
        escapeRiskControlCsvCell(period),
        escapeRiskControlCsvCell(labels.categories.truncationNotice),
        escapeRiskControlCsvCell(labels.severities.medium),
        escapeRiskControlCsvCell('purchase_invoices_truncated'),
        '',
        '',
        '',
        escapeRiskControlCsvCell(bookCurrency),
        escapeRiskControlCsvCell(
          labels.truncationInvoicesDetail(
            summary.scannedPurchaseInvoices,
            summary.totalPurchaseInvoices,
          ),
        ),
      ].join(','),
    );
  }

  if (summary.staleProposalsTruncated) {
    lines.push(
      [
        escapeRiskControlCsvCell(period),
        escapeRiskControlCsvCell(labels.categories.truncationNotice),
        escapeRiskControlCsvCell(labels.severities.medium),
        escapeRiskControlCsvCell('stale_proposals_truncated'),
        '',
        '',
        '',
        escapeRiskControlCsvCell(bookCurrency),
        escapeRiskControlCsvCell(
          labels.truncationProposalsDetail(
            summary.scannedStaleProposals,
            summary.totalStaleProposals,
          ),
        ),
      ].join(','),
    );
  }

  if (unusualEntries && unusualEntries.moreHits > 0) {
    lines.push(
      [
        escapeRiskControlCsvCell(unusualEntries.month || period),
        escapeRiskControlCsvCell(labels.categories.truncationNotice),
        escapeRiskControlCsvCell(labels.severities.medium),
        escapeRiskControlCsvCell('unusual_entries_truncated'),
        '',
        '',
        '',
        escapeRiskControlCsvCell(bookCurrency),
        escapeRiskControlCsvCell(
          labels.truncationUnusualDetail(
            unusualEntries.hits.length,
            unusualEntries.hits.length + unusualEntries.moreHits,
          ),
        ),
      ].join(','),
    );
  }

  if (isGlobalPack && input.unusualEntriesMonthInProgress && labels.unusualMonthInProgressDetail) {
    lines.push(
      [
        escapeRiskControlCsvCell(period),
        escapeRiskControlCsvCell(labels.categories.truncationNotice),
        escapeRiskControlCsvCell(labels.severities.low),
        escapeRiskControlCsvCell('unusual_entries_month_in_progress'),
        '',
        '',
        '',
        escapeRiskControlCsvCell(bookCurrency),
        escapeRiskControlCsvCell(labels.unusualMonthInProgressDetail(period)),
      ].join(','),
    );
  }

  return `${RISK_CONTROL_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

function sanitizeRiskControlFilenameSegment(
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

export function sanitizeRiskControlCsvFilename(
  rawFilename: string,
  fallbackBase = 'risk-control-exceptions',
): string {
  const withoutExt = rawFilename.replace(/\.csv$/i, '');
  const base = sanitizeRiskControlFilenameSegment(withoutExt, fallbackBase, 120);
  return sanitizeDownloadFilename(`${base}.csv`);
}

export function riskControlExceptionsCsvFilename(options: {
  orgSlug?: string | undefined;
  month?: string | undefined;
  isGlobalPack?: boolean | undefined;
  partial?: boolean | undefined;
}): string {
  const slugSegment = options.orgSlug
    ? sanitizeRiskControlFilenameSegment(options.orgSlug, '')
    : '';
  const packSegment = options.isGlobalPack ? 'global' : 'vn';
  const monthSegment = options.month && SAFE_MONTH_RE.test(options.month) ? options.month : '';
  const partialSegment = options.partial ? 'partial' : '';

  const parts = [
    slugSegment,
    'risk-control-exceptions',
    packSegment,
    monthSegment,
    partialSegment,
  ].filter((part) => part.length > 0);

  return sanitizeRiskControlCsvFilename(`${parts.join('-')}.csv`);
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
export function downloadRiskControlCsv(filename: string, csvContent: string): boolean {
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

  const safeFilename = sanitizeRiskControlCsvFilename(filename);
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
          }, RISK_CONTROL_CSV_REVOKE_DELAY_MS);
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
