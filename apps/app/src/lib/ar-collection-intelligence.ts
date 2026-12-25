// SPDX-License-Identifier: AGPL-3.0-only
// Client-side Customer Follow-Up Priority Queue grouping, deterministic decimal.js scoring,
// and formula-safe UTF-8 BOM RFC 4180 CRLF CSV export for Receivable Review (#12688).
// Mirrors modules/finance/src/domain/ar-collection-intelligence.ts with zero JS float math.
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import {
  RECEIVABLE_REVIEW_CSV_UTF8_BOM,
  downloadReceivableReviewCsv,
  escapeReceivableReviewCsvCell,
  formatReceivableReviewDecimalCell,
  normalizeReceivableReviewSearchText,
  sanitizeReceivableReviewCsvFilename,
  type ReceivableReviewBandFilter,
  type ReceivableReviewInvoiceRow,
} from './receivable-review-csv.ts';

export const COLLECTION_PRIORITY_TIERS = ['critical', 'high', 'standard', 'watch'] as const;
export type CollectionPriorityTier = (typeof COLLECTION_PRIORITY_TIERS)[number];

export const COLLECTION_CADENCE_STEPS = [
  'pre_due_3d',
  'gentle_1',
  'firm_2',
  'final_3',
  'escalate_call',
] as const;
export type CollectionCadenceStep = (typeof COLLECTION_CADENCE_STEPS)[number];

export type CollectionChannelMode = 'email_wire' | 'email_zalo';

export const CHRONIC_LATE_MIN_INVOICES = 2;
export const CHRONIC_LATE_MIN_DAYS = 30;
export const CHRONIC_LATE_OLDEST_DAYS = 60;
export const CRITICAL_OLDEST_DAYS = 90;
export const CRITICAL_CHRONIC_WEIGHTED_DAYS = 45;
export const NOTICE_LEVEL_FIRM_DAYS = 15;
export const NOTICE_LEVEL_FINAL_DAYS = 30;

const PRIORITY_TIER_RANK: Record<CollectionPriorityTier, number> = {
  critical: 0,
  high: 1,
  standard: 2,
  watch: 3,
};

const SAFE_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;

export interface CustomerFollowUpPriorityRow {
  partyId: string;
  partyName: string;
  invoiceCount: number;
  overdueInvoiceCount: number;
  invoicesOver30DaysCount: number;
  totalOverdueExposure: string;
  weightedDaysNumerator: string;
  weightedAvgDaysOverdue: string;
  oldestDaysOverdue: number;
  earliestDueDate: string;
  chronicLatePayer: boolean;
  collectionPaused: boolean;
  pausedUntil: string | null;
  priorityTier: CollectionPriorityTier;
  cadenceStep: CollectionCadenceStep;
  channelMode: CollectionChannelMode;
}

export interface CustomerFollowUpQueueSummary {
  customerCount: number;
  chronicLatePayerCount: number;
  criticalCount: number;
  highCount: number;
  standardCount: number;
  watchCount: number;
  totalOverdueExposure: string;
  portfolioWeightedAvgDaysOverdue: string;
}

export interface ArCollectionPriorityCsvLabels {
  headers: {
    asOf: string;
    customer: string;
    priorityTier: string;
    chronicLatePayer: string;
    collectionStatus: string;
    overdueInvoices: string;
    oldestDaysOverdue: string;
    weightedAvgDaysOverdue: string;
    earliestDueDate: string;
    currency: string;
    totalOverdueExposure: string;
    recommendedCadence: string;
    recommendedChannel: string;
  };
  tierLabel: (tier: CollectionPriorityTier) => string;
  cadenceLabel: (step: CollectionCadenceStep) => string;
  channelLabel: (mode: CollectionChannelMode) => string;
  booleanLabel: (flag: boolean) => string;
  statusActiveLabel: string;
  pausedUntilLabel: (date: string) => string;
}

function parsePositiveDecimal(raw: string | null | undefined): DecimalValue | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || !SAFE_DECIMAL_RE.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    return dec.isFinite() && dec.greaterThan(0) ? dec : null;
  } catch {
    return null;
  }
}

function canonicalDecimal(dec: DecimalValue): string {
  return dec.isZero() ? '0' : dec.toFixed();
}

function classifyTier(input: {
  overdueInvoiceCount: number;
  oldestDaysOverdue: number;
  chronicLatePayer: boolean;
  weightedAvgDaysOverdue: DecimalValue;
}): CollectionPriorityTier {
  if (
    input.oldestDaysOverdue >= CRITICAL_OLDEST_DAYS ||
    (input.chronicLatePayer && input.weightedAvgDaysOverdue.greaterThanOrEqualTo(CRITICAL_CHRONIC_WEIGHTED_DAYS))
  ) {
    return 'critical';
  }
  if (input.chronicLatePayer || input.oldestDaysOverdue >= NOTICE_LEVEL_FINAL_DAYS) {
    return 'high';
  }
  if (input.overdueInvoiceCount > 0) {
    return 'standard';
  }
  return 'watch';
}

function recommendCadence(input: {
  priorityTier: CollectionPriorityTier;
  overdueInvoiceCount: number;
  dueTodayInvoiceCount: number;
  oldestDaysOverdue: number;
  chronicLatePayer: boolean;
}): CollectionCadenceStep {
  if (input.priorityTier === 'critical') return 'escalate_call';
  if (input.chronicLatePayer || input.oldestDaysOverdue >= NOTICE_LEVEL_FINAL_DAYS) return 'final_3';
  if (input.oldestDaysOverdue >= NOTICE_LEVEL_FIRM_DAYS) return 'firm_2';
  if (input.overdueInvoiceCount > 0 || input.dueTodayInvoiceCount > 0) return 'gentle_1';
  return 'pre_due_3d';
}

export function customerPriorityKey(item: { partyId: string; partyName: string }): string {
  return item.partyId || item.partyName;
}

/**
 * Filters a pre-scored Customer Follow-Up Priority Queue to only customers who have at least one
 * invoice matching the active search/band filters, preserving each customer's full risk profile
 * (priority tier, chronic flag, total overdue exposure, weighted days, and cadence step).
 */
export function filterCustomerFollowUpQueue(
  allScoredRows: readonly CustomerFollowUpPriorityRow[],
  matchingInvoices: readonly Pick<ReceivableReviewInvoiceRow, 'partyId' | 'partyName'>[],
): CustomerFollowUpPriorityRow[] {
  if (allScoredRows.length === 0 || matchingInvoices.length === 0) return [];
  const matchingKeys = new Set<string>();
  for (const invoice of matchingInvoices) {
    matchingKeys.add(customerPriorityKey(invoice));
  }
  return allScoredRows.filter((row) => matchingKeys.has(customerPriorityKey(row)));
}

function comparePriorityRows(a: CustomerFollowUpPriorityRow, b: CustomerFollowUpPriorityRow): number {
  const tierDiff = PRIORITY_TIER_RANK[a.priorityTier] - PRIORITY_TIER_RANK[b.priorityTier];
  if (tierDiff !== 0) return tierDiff;

  const exposureDiff = new Decimal(b.totalOverdueExposure).comparedTo(new Decimal(a.totalOverdueExposure));
  if (exposureDiff !== 0) return exposureDiff;

  const weightedDiff = new Decimal(b.weightedAvgDaysOverdue).comparedTo(new Decimal(a.weightedAvgDaysOverdue));
  if (weightedDiff !== 0) return weightedDiff;

  if (b.oldestDaysOverdue !== a.oldestDaysOverdue) return b.oldestDaysOverdue - a.oldestDaysOverdue;

  const nameDiff = a.partyName.localeCompare(b.partyName, 'en');
  if (nameDiff !== 0) return nameDiff;

  return a.partyId < b.partyId ? -1 : a.partyId > b.partyId ? 1 : 0;
}

/**
 * Groups overdue invoices by customer, computes deterministic decimal.js scores,
 * and returns the Customer Follow-Up Priority Queue ranked highest urgency first.
 */
export function buildCustomerFollowUpQueue(
  invoices: readonly ReceivableReviewInvoiceRow[],
  options: { isGlobal?: boolean | undefined; asOf?: string | undefined } = {},
): CustomerFollowUpPriorityRow[] {
  const channelMode: CollectionChannelMode = options.isGlobal ? 'email_wire' : 'email_zalo';
  const asOf = options.asOf && SAFE_DATE_RE.test(options.asOf) ? options.asOf : undefined;

  interface CustomerAccumulator {
    partyId: string;
    partyName: string;
    invoiceCount: number;
    overdueInvoiceCount: number;
    dueTodayInvoiceCount: number;
    invoicesOver30DaysCount: number;
    oldestDaysOverdue: number;
    earliestDueDate: string;
    pausedUntil: string | null;
    totalOverdueExposure: DecimalValue;
    weightedDaysNumerator: DecimalValue;
  }

  const byParty = new Map<string, CustomerAccumulator>();

  for (const invoice of invoices) {
    const amount = parsePositiveDecimal(invoice.amountDue);
    if (!amount) continue;
    const days = Number.isFinite(invoice.daysOverdue) ? Math.trunc(invoice.daysOverdue) : 0;
    const key = customerPriorityKey(invoice);
    let acc = byParty.get(key);
    if (!acc) {
      acc = {
        partyId: invoice.partyId,
        partyName: invoice.partyName,
        invoiceCount: 0,
        overdueInvoiceCount: 0,
        dueTodayInvoiceCount: 0,
        invoicesOver30DaysCount: 0,
        oldestDaysOverdue: 0,
        earliestDueDate: invoice.dueDate,
        pausedUntil: null,
        totalOverdueExposure: new Decimal(0),
        weightedDaysNumerator: new Decimal(0),
      };
      byParty.set(key, acc);
    }

    if (invoice.pausedUntil && (acc.pausedUntil === null || invoice.pausedUntil > acc.pausedUntil)) {
      acc.pausedUntil = invoice.pausedUntil;
    }

    acc.invoiceCount += 1;
    if (invoice.dueDate && (!acc.earliestDueDate || invoice.dueDate < acc.earliestDueDate)) {
      acc.earliestDueDate = invoice.dueDate;
    }

    if (days >= 1) {
      acc.overdueInvoiceCount += 1;
      acc.totalOverdueExposure = acc.totalOverdueExposure.plus(amount);
      acc.weightedDaysNumerator = acc.weightedDaysNumerator.plus(amount.times(new Decimal(days)));
      if (days > acc.oldestDaysOverdue) acc.oldestDaysOverdue = days;
      if (days >= CHRONIC_LATE_MIN_DAYS) acc.invoicesOver30DaysCount += 1;
    } else if (days === 0) {
      acc.dueTodayInvoiceCount += 1;
    }
  }

  const rows: CustomerFollowUpPriorityRow[] = [];
  for (const acc of byParty.values()) {
    // Classify tier on unrounded Decimal weighted average so values like 44.95d stay below the 45d threshold.
    const rawWeightedAvg = acc.totalOverdueExposure.greaterThan(0)
      ? acc.weightedDaysNumerator.dividedBy(acc.totalOverdueExposure)
      : new Decimal(0);
    const displayWeightedAvg = rawWeightedAvg.toDecimalPlaces(1, Decimal.ROUND_HALF_UP);
    const chronicLatePayer =
      acc.invoicesOver30DaysCount >= CHRONIC_LATE_MIN_INVOICES || acc.oldestDaysOverdue >= CHRONIC_LATE_OLDEST_DAYS;
    // Inclusive pause check matching domain isCollectionPaused(pausedUntil, today): pausedUntil >= asOf.
    const collectionPaused = Boolean(asOf && acc.pausedUntil !== null && acc.pausedUntil >= asOf);
    const priorityTier = collectionPaused
      ? 'watch'
      : classifyTier({
          overdueInvoiceCount: acc.overdueInvoiceCount,
          oldestDaysOverdue: acc.oldestDaysOverdue,
          chronicLatePayer,
          weightedAvgDaysOverdue: rawWeightedAvg,
        });
    const cadenceStep = collectionPaused
      ? 'pre_due_3d'
      : recommendCadence({
          priorityTier,
          overdueInvoiceCount: acc.overdueInvoiceCount,
          dueTodayInvoiceCount: acc.dueTodayInvoiceCount,
          oldestDaysOverdue: acc.oldestDaysOverdue,
          chronicLatePayer,
        });

    rows.push({
      partyId: acc.partyId,
      partyName: acc.partyName,
      invoiceCount: acc.invoiceCount,
      overdueInvoiceCount: acc.overdueInvoiceCount,
      invoicesOver30DaysCount: acc.invoicesOver30DaysCount,
      totalOverdueExposure: canonicalDecimal(acc.totalOverdueExposure),
      weightedDaysNumerator: canonicalDecimal(acc.weightedDaysNumerator),
      weightedAvgDaysOverdue: canonicalDecimal(displayWeightedAvg),
      oldestDaysOverdue: acc.oldestDaysOverdue,
      earliestDueDate: acc.earliestDueDate,
      chronicLatePayer,
      collectionPaused,
      pausedUntil: acc.pausedUntil,
      priorityTier,
      cadenceStep,
      channelMode,
    });
  }

  return rows.sort(comparePriorityRows);
}

/**
 * Computes exact decimal.js portfolio summary over the Customer Follow-Up Priority Queue.
 */
export function summarizeCustomerFollowUpQueue(
  rows: readonly CustomerFollowUpPriorityRow[],
): CustomerFollowUpQueueSummary {
  let chronicLatePayerCount = 0;
  let criticalCount = 0;
  let highCount = 0;
  let standardCount = 0;
  let watchCount = 0;
  let totalOverdueExposure = new Decimal(0);
  let weightedDaysNumerator = new Decimal(0);

  for (const row of rows) {
    if (row.chronicLatePayer) chronicLatePayerCount += 1;
    if (row.priorityTier === 'critical') criticalCount += 1;
    else if (row.priorityTier === 'high') highCount += 1;
    else if (row.priorityTier === 'standard') standardCount += 1;
    else watchCount += 1;

    const exposure = parsePositiveDecimal(row.totalOverdueExposure);
    if (!exposure) continue;
    totalOverdueExposure = totalOverdueExposure.plus(exposure);
    const exactNumerator = parsePositiveDecimal(row.weightedDaysNumerator);
    if (exactNumerator) {
      weightedDaysNumerator = weightedDaysNumerator.plus(exactNumerator);
    } else {
      const weighted = parsePositiveDecimal(row.weightedAvgDaysOverdue);
      if (weighted) {
        weightedDaysNumerator = weightedDaysNumerator.plus(exposure.times(weighted));
      }
    }
  }

  const portfolioWeighted = totalOverdueExposure.greaterThan(0)
    ? weightedDaysNumerator.dividedBy(totalOverdueExposure).toDecimalPlaces(1, Decimal.ROUND_HALF_UP)
    : new Decimal(0);

  return {
    customerCount: rows.length,
    chronicLatePayerCount,
    criticalCount,
    highCount,
    standardCount,
    watchCount,
    totalOverdueExposure: canonicalDecimal(totalOverdueExposure),
    portfolioWeightedAvgDaysOverdue: canonicalDecimal(portfolioWeighted),
  };
}

/**
 * Builds a formula-safe UTF-8 BOM (\uFEFF) RFC 4180 CRLF CSV export for the Customer Follow-Up Priority Queue.
 */
export function buildArCollectionPriorityCsv(
  rows: readonly CustomerFollowUpPriorityRow[],
  options: {
    asOf: string;
    currency: string;
    labels: ArCollectionPriorityCsvLabels;
  },
): string {
  const { asOf, labels } = options;
  const currency = options.currency.trim().toUpperCase() || 'VND';

  const headerCells = [
    labels.headers.asOf,
    labels.headers.customer,
    labels.headers.priorityTier,
    labels.headers.chronicLatePayer,
    labels.headers.collectionStatus,
    labels.headers.overdueInvoices,
    labels.headers.oldestDaysOverdue,
    labels.headers.weightedAvgDaysOverdue,
    labels.headers.earliestDueDate,
    labels.headers.currency,
    labels.headers.totalOverdueExposure,
    labels.headers.recommendedCadence,
    labels.headers.recommendedChannel,
  ];
  const lines: string[] = [headerCells.map(escapeReceivableReviewCsvCell).join(',')];

  for (const row of rows) {
    const overdueCountCell =
      Number.isInteger(row.overdueInvoiceCount) && row.overdueInvoiceCount >= 0
        ? String(row.overdueInvoiceCount)
        : '0';
    const oldestDaysCell =
      Number.isInteger(row.oldestDaysOverdue) && row.oldestDaysOverdue >= 0
        ? String(row.oldestDaysOverdue)
        : '0';
    const isPaused = row.collectionPaused && row.pausedUntil !== null;
    const statusText = isPaused ? labels.pausedUntilLabel(row.pausedUntil!) : labels.statusActiveLabel;
    const cadenceText = isPaused ? labels.pausedUntilLabel(row.pausedUntil!) : labels.cadenceLabel(row.cadenceStep);

    const cells = [
      escapeReceivableReviewCsvCell(asOf),
      escapeReceivableReviewCsvCell(row.partyName),
      escapeReceivableReviewCsvCell(labels.tierLabel(row.priorityTier)),
      escapeReceivableReviewCsvCell(labels.booleanLabel(row.chronicLatePayer)),
      escapeReceivableReviewCsvCell(statusText),
      overdueCountCell,
      oldestDaysCell,
      formatReceivableReviewDecimalCell(row.weightedAvgDaysOverdue),
      escapeReceivableReviewCsvCell(row.earliestDueDate),
      escapeReceivableReviewCsvCell(currency),
      formatReceivableReviewDecimalCell(row.totalOverdueExposure),
      escapeReceivableReviewCsvCell(cadenceText),
      escapeReceivableReviewCsvCell(labels.channelLabel(row.channelMode)),
    ];
    lines.push(cells.join(','));
  }

  return `${RECEIVABLE_REVIEW_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

function sanitizeSegment(raw: string | null | undefined, maxLength = 48): string {
  const withoutInvisible = (raw ?? '').replace(INVISIBLE_FILENAME_CHARS_RE, '');
  return normalizeReceivableReviewSearchText(withoutInvisible)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
}

/**
 * Generates a sanitized filename for the Customer Follow-Up Priority Queue CSV export.
 */
export function arCollectionPriorityCsvFilename(options: {
  orgSlug?: string | undefined;
  asOf?: string | undefined;
  band?: ReceivableReviewBandFilter | undefined;
  filtered?: boolean | undefined;
  partial?: boolean | undefined;
}): string {
  const slugSegment = options.orgSlug ? sanitizeSegment(options.orgSlug) : '';
  const asOfSegment = options.asOf && SAFE_DATE_RE.test(options.asOf) ? options.asOf : '';
  const bandSegment = options.band && options.band !== 'all' ? sanitizeSegment(options.band, 24) : '';
  const filteredSegment = options.filtered ? 'filtered' : '';
  const partialSegment = options.partial ? 'partial' : '';

  const parts = [
    slugSegment,
    'ar-collection-priority',
    asOfSegment,
    bandSegment,
    filteredSegment,
    partialSegment,
  ].filter((part) => part.length > 0);

  return sanitizeReceivableReviewCsvFilename(`${parts.join('-')}.csv`, 'ar-collection-priority');
}

export function downloadArCollectionPriorityCsv(filename: string, csvContent: string): boolean {
  const safeFilename = sanitizeReceivableReviewCsvFilename(filename, 'ar-collection-priority');
  return downloadReceivableReviewCsv(safeFilename, csvContent);
}
