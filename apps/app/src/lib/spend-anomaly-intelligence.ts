// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic spend anomaly and cost-drift intelligence engine (#12690):
// - Classifies expense-variance supplier/voucher contributors strictly via decimal.js (@ludy/l10n-vn):
//   vendor_price_hike (same or fewer vouchers, amount increased >= 15%), new_recurring_vendor (prior basis = 0),
//   volume_spike (voucher count increased), or one_off_jump.
// - Summarizes unusual posted entry hits by rule with deduplicated decimal.js exposure in explicit bookCurrency.
// - Classifies recurring fixed-expense template and category cost drift strictly via decimal.js against
//   explicit per-template prior amounts, manual budget caps, and 3-month category averages.
// - Builds formula-safe UTF-8 BOM RFC 4180 CRLF CSV exports with sanitized filenames and SSR-safe Blob download.
// Zero JS float arithmetic for money/ratios/thresholds; 100% deterministic with AI off; VN & Global multi-currency parity.
import {
  UNUSUAL_ENTRY_RULES,
  type ExpenseBudgetCategory,
  type ExpenseBudgetCategoryRow,
  type ExpenseVarianceContributor,
  type ExpenseVarianceLine,
  type FinanceUnusualEntries,
  type RecurringExpenseGenerationStatus,
  type RecurringExpenseTemplateView,
  type RecurringExpenseVarianceStatus,
  type RecurringExpenseVarianceSummary,
  type ReviewedHit,
  type UnusualEntryHit,
  type UnusualEntryRule,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { sanitizeDownloadFilename } from './save-file.ts';
import { accountText } from './unusual-entries.ts';

export const SPEND_ANOMALY_CSV_UTF8_BOM = '\uFEFF';
export const SPEND_ANOMALY_CSV_REVOKE_DELAY_MS = 1000;
export const VENDOR_PRICE_HIKE_MIN_PERCENT = '15';
export const RECURRING_DRIFT_MIN_PERCENT = '15';

export const CONTRIBUTOR_DRIFT_KINDS = [
  'vendor_price_hike',
  'new_recurring_vendor',
  'volume_spike',
  'one_off_jump',
] as const;
export type ContributorDriftKind = (typeof CONTRIBUTOR_DRIFT_KINDS)[number];

export const EXPENSE_VARIANCE_FILTERS = ['all', 'up', 'down', 'vendor_price_hike'] as const;
export type ExpenseVarianceFilter = (typeof EXPENSE_VARIANCE_FILTERS)[number];

export const UNUSUAL_ENTRY_RULE_FILTERS = ['all', ...UNUSUAL_ENTRY_RULES] as const;
export type UnusualEntryRuleFilter = (typeof UNUSUAL_ENTRY_RULE_FILTERS)[number];

export const RECURRING_DRIFT_KINDS = [
  'over_budget',
  'drift_up',
  'new_recurring',
  'drift_down',
  'steady',
] as const;
export type RecurringDriftKind = (typeof RECURRING_DRIFT_KINDS)[number];

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r\n]/;
// Strip all whitespace, C0/C1 controls, and invisible Unicode format/filler/tag chars before testing triggers.
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cf}\p{Cc}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/u;
const SINGLE_INVISIBLE_OR_SPACE_RE =
  /^[\s\p{Cf}\p{Cc}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]$/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;
const SAFE_SIGNED_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const PARSEABLE_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const SAFE_MONTH_RE = /^20\d{2}-(0[1-9]|1[0-2])$/;
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const RAW_UUID_RE =
  /^(?:(?:party|doc|voucher|entry):)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseFiniteDecimal(raw: string | null | undefined): DecimalValue | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || !PARSEABLE_DECIMAL_RE.test(trimmed)) return null;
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

export function normalizeBookCurrency(currency: string | null | undefined): string {
  const trimmed = currency?.trim().toUpperCase();
  return trimmed && ISO_CURRENCY_RE.test(trimmed) ? trimmed : 'VND';
}

export function normalizeSpendSearchText(raw: string | null | undefined): string {
  return (raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function searchTokensOf(query: string | null | undefined): string[] {
  const normalized = normalizeSpendSearchText(query);
  return normalized ? normalized.split(' ') : [];
}

export function sanitizeSpendDisplayText(raw: string | null | undefined, fallback = ''): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || RAW_UUID_RE.test(trimmed)) return fallback;
  return trimmed;
}

/** Exact ISO date bounds for a YYYY-MM month, used for 1-click journal drilldown links. */
export function monthDateRange(month: string): { from: string; to: string } | null {
  const match = SAFE_MONTH_RE.exec(month);
  if (!match) return null;
  const year = Number(month.slice(0, 4));
  const monthNum = Number(match[1]);
  const lastDay = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  return {
    from: `${month}-01`,
    to: `${month}-${String(lastDay).padStart(2, '0')}`,
  };
}

// ---------------------------------------------------------------------------
// 1. Expense Variance Contributor & Line Drift Classification (decimal.js)
// ---------------------------------------------------------------------------

export interface ContributorDriftResult {
  kind: ContributorDriftKind;
  /** Unsigned percentage increase rounded to 1 decimal place, or null when basis <= 0. */
  percent: string | null;
  /** Exact canonical decimal change (amount - basis). */
  change: string;
}

export interface ClassifyContributorOptions {
  /** Optional prior-period voucher count when available. */
  priorVouchers?: number | null | undefined;
  /** Comparison basis of the parent line ('previous' single month vs 3-month 'average'). */
  against?: ExpenseVarianceLine['against'] | undefined;
  /** Minimum percentage increase for vendor_price_hike (canonical decimal string, default '15'). */
  priceHikeMinPercent?: string | undefined;
}

/**
 * Classifies an upward expense variance contributor strictly via decimal.js:
 * - basis <= 0 and supplier -> new_recurring_vendor
 * - basis <= 0 and voucher -> one_off_jump
 * - When priorVouchers is known:
 *   - vouchers > priorVouchers -> volume_spike
 *   - vouchers <= priorVouchers and supplier with increase >= 15% -> vendor_price_hike
 *   - otherwise -> one_off_jump
 * - When priorVouchers is omitted (live contract without prior voucher count):
 *   - Against a single previous month ('previous') with basis > 0, prior had at least 1 voucher,
 *     so vouchers <= 1 mathematically guarantees vouchers <= priorVouchers -> vendor_price_hike (>= 15%).
 *   - Otherwise (multi-voucher month or 3-month average where prior count is unknown) -> one_off_jump
 *     (never invents a prior voucher count or falsely blames volume for a multi-invoice price hike).
 * Returns null when change <= 0 (flat or decreasing contributor).
 */
export function classifyVarianceContributor(
  contributor: Pick<ExpenseVarianceContributor, 'kind' | 'vouchers' | 'amount' | 'basis' | 'change'> & {
    priorVouchers?: number | null | undefined;
  },
  options?: ClassifyContributorOptions,
): ContributorDriftResult | null {
  const amount = parseFiniteDecimal(contributor.amount);
  const basis = parseFiniteDecimal(contributor.basis);
  if (!amount || !basis) return null;

  const parsedChange = parseFiniteDecimal(contributor.change);
  const change = parsedChange ?? amount.minus(basis);
  if (change.lte(0)) return null;

  const threshold = parseFiniteDecimal(options?.priceHikeMinPercent) ?? new Decimal(VENDOR_PRICE_HIKE_MIN_PERCENT);

  if (basis.lte(0)) {
    return {
      kind: contributor.kind === 'supplier' ? 'new_recurring_vendor' : 'one_off_jump',
      percent: null,
      change: canonicalDecimalString(change),
    };
  }

  const pct = change.div(basis).mul(100);
  const percentText = pct.toDecimalPlaces(1).toFixed(1);

  const explicitPrior = options?.priorVouchers ?? contributor.priorVouchers;
  if (typeof explicitPrior === 'number' && Number.isInteger(explicitPrior) && explicitPrior >= 0) {
    if (contributor.vouchers > explicitPrior) {
      return {
        kind: 'volume_spike',
        percent: percentText,
        change: canonicalDecimalString(change),
      };
    }
    if (contributor.kind === 'supplier' && pct.gte(threshold)) {
      return {
        kind: 'vendor_price_hike',
        percent: percentText,
        change: canonicalDecimalString(change),
      };
    }
    return {
      kind: 'one_off_jump',
      percent: percentText,
      change: canonicalDecimalString(change),
    };
  }

  // Without an explicit prior voucher count, basis > 0 in a single previous month implies >= 1 prior voucher.
  if (options?.against !== 'average' && contributor.vouchers <= 1 && contributor.kind === 'supplier' && pct.gte(threshold)) {
    return {
      kind: 'vendor_price_hike',
      percent: percentText,
      change: canonicalDecimalString(change),
    };
  }

  return {
    kind: 'one_off_jump',
    percent: percentText,
    change: canonicalDecimalString(change),
  };
}

export interface VarianceLineDriftSummary {
  primaryDrift: ContributorDriftKind | null;
  hasVendorPriceHike: boolean;
  counts: Readonly<Record<ContributorDriftKind, number>>;
}

const DRIFT_PRIORITY: readonly ContributorDriftKind[] = [
  'vendor_price_hike',
  'new_recurring_vendor',
  'volume_spike',
  'one_off_jump',
];

export function classifyVarianceLine(
  line: Pick<ExpenseVarianceLine, 'direction' | 'against' | 'contributors'>,
): VarianceLineDriftSummary {
  const counts: Record<ContributorDriftKind, number> = {
    vendor_price_hike: 0,
    new_recurring_vendor: 0,
    volume_spike: 0,
    one_off_jump: 0,
  };
  for (const contributor of line.contributors) {
    const classified = classifyVarianceContributor(contributor, { against: line.against });
    if (classified) {
      counts[classified.kind] += 1;
    }
  }
  const primaryDrift = DRIFT_PRIORITY.find((kind) => counts[kind] > 0) ?? null;
  return {
    primaryDrift,
    hasVendorPriceHike: counts.vendor_price_hike > 0,
    counts,
  };
}

export function lineHasVendorPriceHike(
  line: Pick<ExpenseVarianceLine, 'direction' | 'against' | 'contributors'>,
): boolean {
  return classifyVarianceLine(line).hasVendorPriceHike;
}

export function matchesExpenseVarianceLine(
  line: ExpenseVarianceLine,
  filter: ExpenseVarianceFilter,
  query: string,
): boolean {
  if (filter === 'up' && line.direction !== 'up') return false;
  if (filter === 'down' && line.direction !== 'down') return false;
  if (filter === 'vendor_price_hike' && !lineHasVendorPriceHike(line)) return false;

  const tokens = searchTokensOf(query);
  if (tokens.length === 0) return true;

  const contributorParts = line.contributors.map((c) =>
    [c.name ?? '', c.description ?? '', c.sourceKind, c.entryDate ?? ''].join(' '),
  );
  const haystack = normalizeSpendSearchText(
    [line.code, line.name ?? '', line.direction, ...contributorParts].join(' '),
  );
  return tokens.every((token) => haystack.includes(token));
}

export function filterExpenseVarianceLines(
  lines: readonly ExpenseVarianceLine[],
  options: { filter: ExpenseVarianceFilter; query: string },
): ExpenseVarianceLine[] {
  return lines.filter((line) => matchesExpenseVarianceLine(line, options.filter, options.query));
}

export function countExpenseVarianceLinesByFilter(
  lines: readonly ExpenseVarianceLine[],
): Record<ExpenseVarianceFilter, number> {
  let up = 0;
  let down = 0;
  let vendorPriceHike = 0;
  for (const line of lines) {
    if (line.direction === 'up') up += 1;
    else if (line.direction === 'down') down += 1;
    if (lineHasVendorPriceHike(line)) vendorPriceHike += 1;
  }
  return {
    all: lines.length,
    up,
    down,
    vendor_price_hike: vendorPriceHike,
  };
}

export interface ExpenseVarianceIntelligenceSummary {
  lineCount: number;
  upCount: number;
  downCount: number;
  vendorPriceHikeLineCount: number;
  vendorPriceHikeContributorCount: number;
  totalCurrentAmount: string;
  totalIncreaseAmount: string;
  totalDecreaseAmount: string;
}

export function summarizeExpenseVarianceLines(
  lines: readonly ExpenseVarianceLine[],
): ExpenseVarianceIntelligenceSummary {
  let upCount = 0;
  let downCount = 0;
  let vendorPriceHikeLineCount = 0;
  let vendorPriceHikeContributorCount = 0;
  let totalCurrent = new Decimal(0);
  let totalIncrease = new Decimal(0);
  let totalDecrease = new Decimal(0);

  for (const line of lines) {
    const amount = parseFiniteDecimal(line.amount);
    if (amount) totalCurrent = totalCurrent.plus(amount);

    if (line.direction === 'up') upCount += 1;
    else if (line.direction === 'down') downCount += 1;

    const drift = classifyVarianceLine(line);
    if (drift.hasVendorPriceHike) {
      vendorPriceHikeLineCount += 1;
      vendorPriceHikeContributorCount += drift.counts.vendor_price_hike;
    }

    const primaryCompare = line.against === 'average' ? line.average : line.previous;
    const fallbackCompare = line.against === 'average' ? line.previous : line.average;
    const change = parseFiniteDecimal(primaryCompare.change ?? fallbackCompare.change);
    if (change) {
      if (change.gt(0)) totalIncrease = totalIncrease.plus(change);
      else if (change.lt(0)) totalDecrease = totalDecrease.plus(change.abs());
    }
  }

  return {
    lineCount: lines.length,
    upCount,
    downCount,
    vendorPriceHikeLineCount,
    vendorPriceHikeContributorCount,
    totalCurrentAmount: canonicalDecimalString(totalCurrent),
    totalIncreaseAmount: canonicalDecimalString(totalIncrease),
    totalDecreaseAmount: canonicalDecimalString(totalDecrease),
  };
}

// ---------------------------------------------------------------------------
// 2. Unusual Posted Entries Filtering & Exposure Summary (decimal.js)
// ---------------------------------------------------------------------------

export interface UnusualEntryDisplayItem {
  hit: UnusualEntryHit;
  reviewed: boolean;
  reviewedByName: string | null;
  reviewedAt: string | null;
}

export function collectUnusualEntryItems(
  data: Pick<FinanceUnusualEntries, 'hits' | 'reviewedHits'>,
  unreviewedOnly: boolean,
): UnusualEntryDisplayItem[] {
  const openItems: UnusualEntryDisplayItem[] = data.hits.map((hit) => ({
    hit,
    reviewed: false,
    reviewedByName: null,
    reviewedAt: null,
  }));
  if (unreviewedOnly) return openItems;
  const reviewedItems: UnusualEntryDisplayItem[] = data.reviewedHits.map((entry: ReviewedHit) => ({
    hit: entry.hit,
    reviewed: true,
    reviewedByName: entry.reviewedByName,
    reviewedAt: entry.reviewedAt,
  }));
  return [...openItems, ...reviewedItems];
}

export function matchesUnusualEntryItem(
  item: UnusualEntryDisplayItem,
  ruleFilter: UnusualEntryRuleFilter,
  query: string,
): boolean {
  if (ruleFilter !== 'all' && item.hit.rule !== ruleFilter) return false;

  const tokens = searchTokensOf(query);
  if (tokens.length === 0) return true;

  const { hit } = item;
  const haystack = normalizeSpendSearchText(
    [
      hit.rule,
      hit.entryDate,
      hit.sourceKind,
      hit.description ?? '',
      hit.partyName ?? '',
      hit.accountCode ?? '',
      hit.accountName ?? '',
      hit.invoiceNumber ?? '',
      item.reviewedByName ?? '',
    ].join(' '),
  );
  return tokens.every((token) => haystack.includes(token));
}

export function filterUnusualEntryItems(
  data: Pick<FinanceUnusualEntries, 'hits' | 'reviewedHits'>,
  options: {
    ruleFilter: UnusualEntryRuleFilter;
    query: string;
    unreviewedOnly: boolean;
  },
): UnusualEntryDisplayItem[] {
  const base = collectUnusualEntryItems(data, options.unreviewedOnly);
  return base.filter((item) => matchesUnusualEntryItem(item, options.ruleFilter, options.query));
}

export function countUnusualEntryItemsByRule(
  items: readonly UnusualEntryDisplayItem[],
): Record<UnusualEntryRuleFilter, number> {
  const counts: Record<UnusualEntryRuleFilter, number> = {
    all: items.length,
    duplicate_invoice: 0,
    control_manual: 0,
    amount_outlier: 0,
    new_account: 0,
    off_day: 0,
  };
  for (const item of items) {
    counts[item.hit.rule] += 1;
  }
  return counts;
}

export interface UnusualRuleExposure {
  count: number;
  exposure: string;
}

export interface UnusualEntriesExposureSummary {
  bookCurrency: string;
  totalCount: number;
  unreviewedCount: number;
  reviewedCount: number;
  uniqueEntryCount: number;
  /** Deduplicated by entryId so a voucher triggering multiple rules is never double-counted. */
  totalExposure: string;
  /** Sum across all hits (matches sum of per-rule exposures). */
  grossExposure: string;
  byRule: Readonly<Record<UnusualEntryRule, UnusualRuleExposure>>;
}

export function summarizeUnusualEntryExposure(
  items: readonly UnusualEntryDisplayItem[],
  bookCurrency?: string | null,
): UnusualEntriesExposureSummary {
  const currency = normalizeBookCurrency(bookCurrency);
  let unreviewedCount = 0;
  let reviewedCount = 0;
  let grossTotal = new Decimal(0);
  const perEntryMax = new Map<string, DecimalValue>();
  const ruleCounts: Record<UnusualEntryRule, number> = {
    duplicate_invoice: 0,
    control_manual: 0,
    amount_outlier: 0,
    new_account: 0,
    off_day: 0,
  };
  const ruleSums: Record<UnusualEntryRule, DecimalValue> = {
    duplicate_invoice: new Decimal(0),
    control_manual: new Decimal(0),
    amount_outlier: new Decimal(0),
    new_account: new Decimal(0),
    off_day: new Decimal(0),
  };

  for (const item of items) {
    if (item.reviewed) reviewedCount += 1;
    else unreviewedCount += 1;

    const absAmount = (parseFiniteDecimal(item.hit.amount) ?? new Decimal(0)).abs();
    grossTotal = grossTotal.plus(absAmount);
    ruleCounts[item.hit.rule] += 1;
    ruleSums[item.hit.rule] = ruleSums[item.hit.rule].plus(absAmount);

    const existing = perEntryMax.get(item.hit.entryId);
    if (!existing || absAmount.gt(existing)) {
      perEntryMax.set(item.hit.entryId, absAmount);
    }
  }

  let uniqueTotal = new Decimal(0);
  for (const entryAmount of perEntryMax.values()) {
    uniqueTotal = uniqueTotal.plus(entryAmount);
  }

  const byRule: Record<UnusualEntryRule, UnusualRuleExposure> = {
    duplicate_invoice: { count: ruleCounts.duplicate_invoice, exposure: canonicalDecimalString(ruleSums.duplicate_invoice) },
    control_manual: { count: ruleCounts.control_manual, exposure: canonicalDecimalString(ruleSums.control_manual) },
    amount_outlier: { count: ruleCounts.amount_outlier, exposure: canonicalDecimalString(ruleSums.amount_outlier) },
    new_account: { count: ruleCounts.new_account, exposure: canonicalDecimalString(ruleSums.new_account) },
    off_day: { count: ruleCounts.off_day, exposure: canonicalDecimalString(ruleSums.off_day) },
  };

  return {
    bookCurrency: currency,
    totalCount: items.length,
    unreviewedCount,
    reviewedCount,
    uniqueEntryCount: perEntryMax.size,
    totalExposure: canonicalDecimalString(uniqueTotal),
    grossExposure: canonicalDecimalString(grossTotal),
    byRule,
  };
}

// ---------------------------------------------------------------------------
// 3. Recurring Fixed-Expense Cost Drift Classification (decimal.js)
// ---------------------------------------------------------------------------

export interface RecurringCostDriftResult {
  kind: RecurringDriftKind;
  baselineSource: 'prior' | 'budget_cap' | 'avg_3m' | 'none';
  baseline: string;
  /** Signed canonical decimal difference (template amount - baseline). */
  delta: string;
  /** Unsigned canonical decimal difference. */
  absDelta: string;
  /** Unsigned percentage change rounded to 1 decimal place, or null when baseline is 0. */
  percent: string | null;
  /** Template share of manual category budget cap (1 decimal place), or null when no manual cap > 0. */
  shareOfCapPercent: string | null;
}

export interface ClassifyRecurringDriftOptions {
  categoryRow?: Pick<ExpenseBudgetCategoryRow, 'category' | 'budget' | 'actual' | 'defaultBudget' | 'source'> | null | undefined;
  /** Optional explicit per-template prior amount. */
  priorAmount?: string | null | undefined;
  /** Drift threshold percentage (default '15'). */
  thresholdPercent?: string | undefined;
}

export function sumActiveRecurringByCategory(
  templates: readonly Pick<RecurringExpenseTemplateView, 'category' | 'amount' | 'active'>[],
): Partial<Record<ExpenseBudgetCategory, string>> {
  const sums = new Map<ExpenseBudgetCategory, DecimalValue>();
  for (const item of templates) {
    if (!item.active) continue;
    const dec = parseFiniteDecimal(item.amount);
    if (!dec) continue;
    const current = sums.get(item.category) ?? new Decimal(0);
    sums.set(item.category, current.plus(dec));
  }
  const result: Partial<Record<ExpenseBudgetCategory, string>> = {};
  for (const [category, total] of sums.entries()) {
    result[category] = canonicalDecimalString(total);
  }
  return result;
}

/**
 * Classifies template-level recurring-cost drift strictly via decimal.js:
 * - Only emits drift_down or prior-based drift_up/new_recurring against a real per-template priorAmount.
 * - Without priorAmount, never compares a single recurring template against total category spend as a "Cost down".
 * - Evaluates manual budget cap only when categoryRow.source === 'manual': if this template alone exceeds the
 *   manual cap -> over_budget; otherwise returns steady with shareOfCapPercent.
 * - When source === 'default_3m_avg' and this single template alone exceeds the entire category's 3-month average
 *   by >= 15%, emits drift_up (mathematically guaranteed upward drift since recurring <= total spend).
 * Returns null when the template is paused or when no template-level signal applies.
 */
export function classifyRecurringCostDrift(
  template: Pick<RecurringExpenseTemplateView, 'category' | 'amount' | 'active'>,
  options?: ClassifyRecurringDriftOptions,
): RecurringCostDriftResult | null {
  if (!template.active) return null;
  const amount = parseFiniteDecimal(template.amount);
  if (!amount) return null;

  const threshold = parseFiniteDecimal(options?.thresholdPercent) ?? new Decimal(RECURRING_DRIFT_MIN_PERCENT);
  const categoryRow = options?.categoryRow ?? null;
  const hasManualCap = categoryRow?.source === 'manual';
  const manualCap = hasManualCap ? parseFiniteDecimal(categoryRow.budget) : null;
  const shareOfCapPercent =
    manualCap && manualCap.gt(0) ? amount.div(manualCap).mul(100).toDecimalPlaces(1).toFixed(1) : null;

  // 1. Explicit per-template prior amount takes precedence when provided.
  const prior = parseFiniteDecimal(options?.priorAmount);
  if (prior !== null) {
    if (prior.lte(0)) {
      return {
        kind: 'new_recurring',
        baselineSource: 'prior',
        baseline: '0',
        delta: canonicalDecimalString(amount),
        absDelta: canonicalDecimalString(amount.abs()),
        percent: null,
        shareOfCapPercent,
      };
    }
    const delta = amount.minus(prior);
    const absPct = delta.abs().div(prior).mul(100);
    const percentText = absPct.toDecimalPlaces(1).toFixed(1);
    const kind: RecurringDriftKind = delta.gt(0) && absPct.gte(threshold)
      ? 'drift_up'
      : delta.lt(0) && absPct.gte(threshold)
        ? 'drift_down'
        : 'steady';
    return {
      kind,
      baselineSource: 'prior',
      baseline: canonicalDecimalString(prior),
      delta: canonicalDecimalString(delta),
      absDelta: canonicalDecimalString(delta.abs()),
      percent: percentText,
      shareOfCapPercent,
    };
  }

  if (!categoryRow) return null;

  // 2. Manual budget cap evaluation for this individual template (never fires for default_3m_avg).
  // Supports manualCap === 0 (valid per zBudgetAmount): positive spend against a 0 cap is over_budget with percent: null.
  if (manualCap && manualCap.gte(0)) {
    if (amount.gt(manualCap)) {
      const delta = amount.minus(manualCap);
      const pct = manualCap.gt(0) ? delta.div(manualCap).mul(100).toDecimalPlaces(1).toFixed(1) : null;
      return {
        kind: 'over_budget',
        baselineSource: 'budget_cap',
        baseline: canonicalDecimalString(manualCap),
        delta: canonicalDecimalString(delta),
        absDelta: canonicalDecimalString(delta.abs()),
        percent: pct,
        shareOfCapPercent,
      };
    }
    if (manualCap.gt(0)) {
      return {
        kind: 'steady',
        baselineSource: 'budget_cap',
        baseline: canonicalDecimalString(manualCap),
        delta: '0',
        absDelta: '0',
        percent: '0.0',
        shareOfCapPercent,
      };
    }
  }

  // 3. Against 3-month category average, only flag upward drift when this single template alone
  // exceeds the entire category's 3-month average by >= 15% (never emit false "Cost down").
  const avg3m = parseFiniteDecimal(categoryRow.defaultBudget);
  if (avg3m && avg3m.gt(0) && amount.gt(avg3m)) {
    const delta = amount.minus(avg3m);
    const pct = delta.div(avg3m).mul(100);
    if (pct.gte(threshold)) {
      return {
        kind: 'drift_up',
        baselineSource: 'avg_3m',
        baseline: canonicalDecimalString(avg3m),
        delta: canonicalDecimalString(delta),
        absDelta: canonicalDecimalString(delta.abs()),
        percent: pct.toDecimalPlaces(1).toFixed(1),
        shareOfCapPercent: null,
      };
    }
  }

  return null;
}

export interface RecurringCategoryDriftAlert {
  category: ExpenseBudgetCategory;
  kind: 'over_budget' | 'drift_up';
  commitment: string;
  baseline: string;
  delta: string;
  /** Unsigned percentage rounded to 1 decimal place, or null when manual cap is 0. */
  percent: string | null;
  templateCount: number;
}

/**
 * Evaluates category-level recurring commitment once per category (strict decimal.js):
 * - Manual cap exceeded (source === 'manual' && commitment > budget) -> over_budget
 * - Otherwise when defaultBudget > 0 and active recurring commitment alone exceeds the category's
 *   3-month average total spend by >= 15% -> drift_up
 * Prevents overstating counts by reporting each over-cap/drifting category exactly once.
 */
export function summarizeRecurringCategoryDrifts(
  templates: readonly Pick<RecurringExpenseTemplateView, 'category' | 'amount' | 'active'>[],
  categories: readonly Pick<ExpenseBudgetCategoryRow, 'category' | 'budget' | 'actual' | 'defaultBudget' | 'source'>[],
  thresholdPercent = RECURRING_DRIFT_MIN_PERCENT,
): RecurringCategoryDriftAlert[] {
  const threshold = parseFiniteDecimal(thresholdPercent) ?? new Decimal(RECURRING_DRIFT_MIN_PERCENT);
  const categoryByKey = new Map<
    ExpenseBudgetCategory,
    Pick<ExpenseBudgetCategoryRow, 'category' | 'budget' | 'actual' | 'defaultBudget' | 'source'>
  >();
  for (const row of categories) {
    categoryByKey.set(row.category, row);
  }

  const activeByCategory = new Map<ExpenseBudgetCategory, { total: DecimalValue; count: number }>();
  for (const item of templates) {
    if (!item.active) continue;
    const dec = parseFiniteDecimal(item.amount);
    if (!dec) continue;
    const existing = activeByCategory.get(item.category);
    if (existing) {
      existing.total = existing.total.plus(dec);
      existing.count += 1;
    } else {
      activeByCategory.set(item.category, { total: dec, count: 1 });
    }
  }

  const alerts: RecurringCategoryDriftAlert[] = [];
  for (const [category, { total, count }] of activeByCategory.entries()) {
    const row = categoryByKey.get(category);
    if (!row) continue;

    if (row.source === 'manual') {
      const cap = parseFiniteDecimal(row.budget);
      if (cap && cap.gte(0) && total.gt(cap)) {
        const delta = total.minus(cap);
        const pct = cap.gt(0) ? delta.div(cap).mul(100).toDecimalPlaces(1).toFixed(1) : null;
        alerts.push({
          category,
          kind: 'over_budget',
          commitment: canonicalDecimalString(total),
          baseline: canonicalDecimalString(cap),
          delta: canonicalDecimalString(delta),
          percent: pct,
          templateCount: count,
        });
        continue;
      }
    }

    const avg3m = parseFiniteDecimal(row.defaultBudget);
    if (avg3m && avg3m.gt(0) && total.gt(avg3m)) {
      const delta = total.minus(avg3m);
      const pct = delta.div(avg3m).mul(100);
      if (pct.gte(threshold)) {
        alerts.push({
          category,
          kind: 'drift_up',
          commitment: canonicalDecimalString(total),
          baseline: canonicalDecimalString(avg3m),
          delta: canonicalDecimalString(delta),
          percent: pct.toDecimalPlaces(1).toFixed(1),
          templateCount: count,
        });
      }
    }
  }

  return alerts;
}

export interface RecurringDriftPortfolioSummary {
  activeCount: number;
  driftingTemplateCount: number;
  driftingCategoryCount: number;
  activeMonthlyTotal: string;
}

export function summarizeRecurringDriftPortfolio(
  templates: readonly RecurringExpenseTemplateView[],
  driftsById: ReadonlyMap<string, RecurringCostDriftResult>,
  categoryAlerts: readonly RecurringCategoryDriftAlert[] = [],
): RecurringDriftPortfolioSummary {
  let activeCount = 0;
  let driftingTemplateCount = 0;
  let total = new Decimal(0);

  for (const item of templates) {
    if (!item.active) continue;
    activeCount += 1;
    const dec = parseFiniteDecimal(item.amount);
    if (dec) total = total.plus(dec);
    const drift = driftsById.get(item.id);
    if (drift && (drift.kind === 'drift_up' || drift.kind === 'over_budget')) {
      driftingTemplateCount += 1;
    }
  }

  return {
    activeCount,
    driftingTemplateCount,
    driftingCategoryCount: categoryAlerts.length,
    activeMonthlyTotal: canonicalDecimalString(total),
  };
}

// ---------------------------------------------------------------------------
// 4. Formula-Safe UTF-8 BOM RFC 4180 CRLF CSV Builders & Safe Download
// ---------------------------------------------------------------------------

function stripLeadingNonTriggerInvisible(raw: string): string {
  let offset = 0;
  for (const ch of raw) {
    if (ch === '\t' || ch === '\r' || ch === '\n') break;
    if (!SINGLE_INVISIBLE_OR_SPACE_RE.test(ch)) break;
    offset += ch.length;
  }
  return offset === 0 ? raw : raw.slice(offset);
}

/**
 * Neutralizes spreadsheet formula triggers (=, +, -, @, \t, \r, \n) at index 0
 * and after any leading whitespace or invisible Unicode control/format/filler/tag prefixes.
 */
export function neutralizeSpendCsvFormula(raw: string): string {
  if (raw.length === 0) return '';
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.trimStart()) ||
    FORMULA_INJECTION_PREFIX_RE.test(stripLeadingNonTriggerInvisible(raw)) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.replace(LEADING_WHITESPACE_AND_INVISIBLE_RE, ''))
  ) {
    return `'${raw}`;
  }
  return raw;
}

/** Formula-neutralizes and RFC 4180 quotes every text cell. */
export function escapeSpendCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeSpendCsvFormula(raw ?? '');
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats a numeric cell as a canonical decimal.js string (zero JS float math).
 * Non-numeric or formula-like values fall back to formula-neutralized RFC 4180 escaping.
 */
export function formatSpendCsvDecimalCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  const dec = parseFiniteDecimal(trimmed);
  if (!dec) {
    return escapeSpendCsvCell(raw);
  }
  const canonical = canonicalDecimalString(dec);
  return SAFE_SIGNED_DECIMAL_RE.test(canonical) ? canonical : escapeSpendCsvCell(raw);
}

export interface ExpenseVarianceCsvLabels {
  headers: {
    period: string;
    accountCode: string;
    accountName: string;
    direction: string;
    currency: string;
    currentAmount: string;
    previousBasis: string;
    previousChange: string;
    previousPercent: string;
    averageBasis: string;
    averageChange: string;
    averagePercent: string;
    vouchers: string;
    driftClassification: string;
    topContributors: string;
  };
  directionLabel: (line: ExpenseVarianceLine) => string;
  driftLabel: (kind: ContributorDriftKind, percent: string | null) => string;
  contributorSummary: (contributor: ExpenseVarianceContributor, drift: ContributorDriftResult | null) => string;
}

export interface BuildExpenseVarianceCsvInput {
  month: string;
  bookCurrency: string;
  lines: readonly ExpenseVarianceLine[];
  labels: ExpenseVarianceCsvLabels;
}

export function buildExpenseVarianceCsv(input: BuildExpenseVarianceCsvInput): string {
  const currency = normalizeBookCurrency(input.bookCurrency);
  const { headers } = input.labels;
  const headerCells = [
    headers.period,
    headers.accountCode,
    headers.accountName,
    headers.direction,
    headers.currency,
    headers.currentAmount,
    headers.previousBasis,
    headers.previousChange,
    headers.previousPercent,
    headers.averageBasis,
    headers.averageChange,
    headers.averagePercent,
    headers.vouchers,
    headers.driftClassification,
    headers.topContributors,
  ];
  const rows: string[] = [headerCells.map(escapeSpendCsvCell).join(',')];

  for (const line of input.lines) {
    const lineDrift = classifyVarianceLine(line);
    let primaryPercent: string | null = null;
    if (lineDrift.primaryDrift) {
      for (const contributor of line.contributors) {
        const res = classifyVarianceContributor(contributor, { against: line.against });
        if (res?.kind === lineDrift.primaryDrift) {
          primaryPercent = res.percent;
          break;
        }
      }
    }
    const driftText = lineDrift.primaryDrift
      ? input.labels.driftLabel(lineDrift.primaryDrift, primaryPercent)
      : '';
    const contributorsText = line.contributors
      .map((contributor) =>
        input.labels.contributorSummary(
          contributor,
          classifyVarianceContributor(contributor, { against: line.against }),
        ),
      )
      .filter((text) => text.trim().length > 0)
      .join('; ');

    rows.push(
      [
        escapeSpendCsvCell(input.month),
        escapeSpendCsvCell(line.code),
        escapeSpendCsvCell(sanitizeSpendDisplayText(line.name)),
        escapeSpendCsvCell(input.labels.directionLabel(line)),
        escapeSpendCsvCell(currency),
        formatSpendCsvDecimalCell(line.amount),
        formatSpendCsvDecimalCell(line.previous.basis),
        formatSpendCsvDecimalCell(line.previous.change),
        formatSpendCsvDecimalCell(line.previous.percent),
        formatSpendCsvDecimalCell(line.average.basis),
        formatSpendCsvDecimalCell(line.average.change),
        formatSpendCsvDecimalCell(line.average.percent),
        String(line.vouchers),
        escapeSpendCsvCell(driftText),
        escapeSpendCsvCell(contributorsText),
      ].join(','),
    );
  }

  return `${SPEND_ANOMALY_CSV_UTF8_BOM}${rows.join('\r\n')}\r\n`;
}

export interface UnusualEntriesCsvLabels {
  headers: {
    period: string;
    rule: string;
    status: string;
    entryDate: string;
    sourceKind: string;
    account: string;
    counterparty: string;
    description: string;
    currency: string;
    amount: string;
    detail: string;
    reviewedBy: string;
    reviewedAt: string;
  };
  ruleLabel: (rule: UnusualEntryRule) => string;
  sourceKindLabel: (sourceKind: UnusualEntryHit['sourceKind']) => string;
  statusLabel: (reviewed: boolean) => string;
  detailText: (hit: UnusualEntryHit) => string;
}

export interface BuildUnusualEntriesCsvInput {
  month: string;
  bookCurrency: string;
  items: readonly UnusualEntryDisplayItem[];
  labels: UnusualEntriesCsvLabels;
}

export function buildUnusualEntriesCsv(input: BuildUnusualEntriesCsvInput): string {
  const currency = normalizeBookCurrency(input.bookCurrency);
  const { headers } = input.labels;
  const headerCells = [
    headers.period,
    headers.rule,
    headers.status,
    headers.entryDate,
    headers.sourceKind,
    headers.account,
    headers.counterparty,
    headers.description,
    headers.currency,
    headers.amount,
    headers.detail,
    headers.reviewedBy,
    headers.reviewedAt,
  ];
  const rows: string[] = [headerCells.map(escapeSpendCsvCell).join(',')];

  for (const item of input.items) {
    const { hit } = item;
    rows.push(
      [
        escapeSpendCsvCell(input.month),
        escapeSpendCsvCell(input.labels.ruleLabel(hit.rule)),
        escapeSpendCsvCell(input.labels.statusLabel(item.reviewed)),
        escapeSpendCsvCell(hit.entryDate),
        escapeSpendCsvCell(input.labels.sourceKindLabel(hit.sourceKind)),
        escapeSpendCsvCell(sanitizeSpendDisplayText(accountText(hit))),
        escapeSpendCsvCell(sanitizeSpendDisplayText(hit.partyName)),
        escapeSpendCsvCell(sanitizeSpendDisplayText(hit.description)),
        escapeSpendCsvCell(currency),
        formatSpendCsvDecimalCell(hit.amount),
        escapeSpendCsvCell(input.labels.detailText(hit)),
        escapeSpendCsvCell(sanitizeSpendDisplayText(item.reviewedByName)),
        escapeSpendCsvCell(item.reviewedAt ?? ''),
      ].join(','),
    );
  }

  return `${SPEND_ANOMALY_CSV_UTF8_BOM}${rows.join('\r\n')}\r\n`;
}

function sanitizeSpendFilenameSegment(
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

export function sanitizeSpendCsvFilename(
  rawFilename: string,
  fallbackBase = 'spend-anomaly-export',
): string {
  const withoutExt = rawFilename.replace(/\.csv$/i, '');
  const base = sanitizeSpendFilenameSegment(withoutExt, fallbackBase, 120);
  return sanitizeDownloadFilename(`${base}.csv`);
}

export function expenseVarianceCsvFilename(options: {
  orgSlug?: string | undefined;
  month?: string | undefined;
  filter?: ExpenseVarianceFilter | undefined;
  partial?: boolean | undefined;
}): string {
  const slugPart = options.orgSlug ? sanitizeSpendFilenameSegment(options.orgSlug, '') : '';
  const monthPart = options.month && SAFE_MONTH_RE.test(options.month) ? options.month : '';
  const filterPart =
    options.filter && options.filter !== 'all'
      ? sanitizeSpendFilenameSegment(options.filter, '')
      : '';
  const partialPart = options.partial ? 'partial' : '';
  const parts = [slugPart, 'expense-variance', monthPart, filterPart, partialPart].filter(
    (part) => part.length > 0,
  );
  return sanitizeSpendCsvFilename(`${parts.join('-')}.csv`, 'expense-variance');
}

export function unusualEntriesCsvFilename(options: {
  orgSlug?: string | undefined;
  month?: string | undefined;
  ruleFilter?: UnusualEntryRuleFilter | undefined;
  partial?: boolean | undefined;
}): string {
  const slugPart = options.orgSlug ? sanitizeSpendFilenameSegment(options.orgSlug, '') : '';
  const monthPart = options.month && SAFE_MONTH_RE.test(options.month) ? options.month : '';
  const rulePart =
    options.ruleFilter && options.ruleFilter !== 'all'
      ? sanitizeSpendFilenameSegment(options.ruleFilter, '')
      : '';
  const partialPart = options.partial ? 'partial' : '';
  const parts = [slugPart, 'unusual-entries', monthPart, rulePart, partialPart].filter(
    (part) => part.length > 0,
  );
  return sanitizeSpendCsvFilename(`${parts.join('-')}.csv`, 'unusual-entries');
}

export interface RecurringExpenseVarianceCsvLabels {
  headers: {
    month: string;
    template: string;
    category: string;
    account: string;
    supplier: string;
    currency: string;
    expectedAmount: string;
    postedAmount: string;
    varianceAmount: string;
    variancePercent: string;
    status: string;
    draftStatus: string;
    dueDate: string;
  };
  categoryLabel: (category: ExpenseBudgetCategory) => string;
  statusLabel: (status: RecurringExpenseVarianceStatus) => string;
  draftStatusLabel: (status: RecurringExpenseGenerationStatus) => string;
}

export function buildRecurringExpenseVarianceCsv(params: {
  summary: RecurringExpenseVarianceSummary;
  bookCurrency: string;
  labels: RecurringExpenseVarianceCsvLabels;
}): string {
  const currency = normalizeBookCurrency(params.bookCurrency);
  const h = params.labels.headers;
  const rows: string[] = [
    [
      h.month,
      h.template,
      h.category,
      h.account,
      h.supplier,
      h.currency,
      h.expectedAmount,
      h.postedAmount,
      h.varianceAmount,
      h.variancePercent,
      h.status,
      h.draftStatus,
      h.dueDate,
    ]
      .map(escapeSpendCsvCell)
      .join(','),
  ];

  for (const item of params.summary.items) {
    rows.push(
      [
        params.summary.month,
        sanitizeSpendDisplayText(item.label),
        params.labels.categoryLabel(item.category),
        item.expenseAccount,
        sanitizeSpendDisplayText(item.partyName),
        currency,
        formatSpendCsvDecimalCell(item.expectedAmount),
        formatSpendCsvDecimalCell(item.postedAmount),
        formatSpendCsvDecimalCell(item.varianceAmount),
        formatSpendCsvDecimalCell(item.variancePercent),
        params.labels.statusLabel(item.status),
        params.labels.draftStatusLabel(item.generationStatus),
        item.voucherDate,
      ]
        .map(escapeSpendCsvCell)
        .join(','),
    );
  }

  return `${SPEND_ANOMALY_CSV_UTF8_BOM}${rows.join('\r\n')}\r\n`;
}

export function recurringExpenseVarianceCsvFilename(options: {
  orgSlug?: string | null | undefined;
  month?: string | null | undefined;
}): string {
  const slugPart = options.orgSlug ? sanitizeSpendFilenameSegment(options.orgSlug, '') : '';
  const monthPart = options.month && SAFE_MONTH_RE.test(options.month) ? options.month : '';
  const parts = [slugPart, 'recurring-expense-variance', monthPart].filter((part) => part.length > 0);
  return sanitizeSpendCsvFilename(`${parts.join('-')}.csv`, 'recurring-expense-variance');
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
 * cleanup so browsers finish reading the Blob before revocation. Safe to call in SSR.
 */
export function downloadSpendAnomalyCsv(filename: string, csvContent: string): boolean {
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

  const safeFilename = sanitizeSpendCsvFilename(filename);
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
          }, SPEND_ANOMALY_CSV_REVOKE_DELAY_MS);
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
