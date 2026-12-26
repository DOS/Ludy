// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain helpers for recurring fixed-expense voucher templates, per-month draft generation (Wave 65b; Refs #7892),
// and deterministic recurring operating expense variance detection + formula-safe CSV export (Wave 28-5; Refs #13051).
// Zero DB or network calls; all monetary and ratio math uses decimal.js (@ludy/l10n-vn).
import {
  RECURRING_EXPENSE_SPIKE_THRESHOLD_PERCENT,
  type ExpenseBudgetCategory,
  type RecurringExpenseGenerationStatus,
  type RecurringExpenseTemplateView,
  type RecurringExpenseVarianceItem,
  type RecurringExpenseVarianceStatus,
  type RecurringExpenseVarianceSummary,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';

/** Number of calendar days in a YYYY-MM month (handles Gregorian leap years). */
export function daysInMonth(periodYm: string): number {
  const year = Number(periodYm.slice(0, 4));
  const month = Number(periodYm.slice(5, 7));
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    throw new RangeError(`Invalid YYYY-MM period: ${periodYm}`);
  }
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Clamps a template's day_of_month (1..31) to the last calendar day of `periodYm`
 * without drifting across months (e.g., day 31 -> 2026-02-28 in Feb, 2026-03-31 in Mar).
 */
export function clampDayToMonth(periodYm: string, dayOfMonth: number): string {
  const maxDay = daysInMonth(periodYm);
  const clamped = Math.max(1, Math.min(Math.trunc(dayOfMonth), maxDay));
  return `${periodYm}-${String(clamped).padStart(2, '0')}`;
}

/** Proposal statuses that hold an active or posted draft for the period and block regeneration. */
export const RECURRING_EXPENSE_BLOCKING_PROPOSAL_STATUSES = ['pending', 'approved', 'executed'] as const;

/** Proposal statuses representing an unposted draft awaiting approval or execution. */
export const RECURRING_EXPENSE_PENDING_PROPOSAL_STATUSES = ['pending', 'approved'] as const;

/** Proposal statuses that count as posted/completed for the period. */
export const RECURRING_EXPENSE_COMPLETED_PROPOSAL_STATUSES = ['executed'] as const;

/** Maps a linked proposal's status (or absence of one) to the template's monthly generation status. */
export function mapProposalStatusToGenerationStatus(proposalStatus: string | null | undefined): RecurringExpenseGenerationStatus {
  if (!proposalStatus) return 'not_generated';
  if (proposalStatus === 'pending') return 'pending_approval';
  if (proposalStatus === 'approved' || proposalStatus === 'executed') return 'approved';
  return 'rejected';
}

/** Builds a concise cash/bank voucher description from a template label and period (capped to 300 chars). */
export function buildRecurringVoucherDescription(label: string, periodYm: string): string {
  const trimmed = label.trim();
  const suffix = ` (${periodYm})`;
  const maxBase = 300 - suffix.length;
  const base = trimmed.length > maxBase ? trimmed.slice(0, maxBase).trimEnd() : trimmed;
  return `${base}${suffix}`;
}

// ---------------------------------------------------------------------------
// Wave 28-5 (#13051): Deterministic recurring expense variance & CSV builder
// ---------------------------------------------------------------------------

export const RECURRING_EXPENSE_CSV_UTF8_BOM = '\uFEFF';
export const RECURRING_EXPENSE_VARIANCE_SPIKE_PERCENT = RECURRING_EXPENSE_SPIKE_THRESHOLD_PERCENT;

const PARSEABLE_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const SAFE_SIGNED_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r\n]/;
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cf}\p{Cc}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/u;
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;

const STATUS_RANK: Readonly<Record<RecurringExpenseVarianceStatus, number>> = {
  missing_bill: 0,
  price_spike: 1,
  on_track: 2,
  inactive: 3,
};

function parseDecimal(raw: string | null | undefined): DecimalValue {
  if (!raw) return new Decimal(0);
  const trimmed = raw.trim();
  if (!PARSEABLE_DECIMAL_RE.test(trimmed)) return new Decimal(0);
  try {
    const value = new Decimal(trimmed);
    return value.isFinite() ? value : new Decimal(0);
  } catch {
    return new Decimal(0);
  }
}

function canonicalDecimal(value: DecimalValue): string {
  return value.isZero() ? '0' : value.toFixed();
}

function formatPercent(value: DecimalValue): string {
  const rounded = value.toDecimalPlaces(1);
  return rounded.isZero() ? '0.0' : rounded.toFixed(1);
}

export interface RecurringExpensePostedLine {
  accountCode: string;
  partyId: string | null;
  netAmount: string;
}

export type RecurringExpenseVarianceTemplateInput = Pick<
  RecurringExpenseTemplateView,
  | 'id'
  | 'label'
  | 'category'
  | 'voucherType'
  | 'amount'
  | 'partyId'
  | 'partyName'
  | 'expenseAccount'
  | 'cashAccount'
  | 'dayOfMonth'
  | 'active'
  | 'generationStatus'
  | 'proposalId'
  | 'voucherDate'
>;

export interface EvaluateRecurringExpenseVarianceParams {
  month: string;
  templates: readonly RecurringExpenseVarianceTemplateInput[];
  postedLines: readonly RecurringExpensePostedLine[];
  /** Strict percentage threshold for price spike detection (default '20' for >20%). */
  spikeThresholdPercent?: string | undefined;
}

/**
 * Compares expected monthly recurring operating expense templates against posted ledger bills
 * for `month` using pure decimal.js arithmetic (safe zero-baseline handling):
 * - Active template with posted <= 0 -> `missing_bill` (flags month-end accrual proposal)
 * - Active template with expected > 0 and ((posted - expected) / expected) * 100 > threshold (default 20%) -> `price_spike`
 * - Active template with expected <= 0 and posted > 0 -> `price_spike` with `variancePercent: null` (never divides by zero)
 * - Active template with posted > 0 within threshold -> `on_track`
 * - Paused template -> `inactive`
 */
export function evaluateRecurringExpenseVariance(
  params: EvaluateRecurringExpenseVarianceParams,
): RecurringExpenseVarianceSummary {
  const parsedThreshold = params.spikeThresholdPercent ? parseDecimal(params.spikeThresholdPercent) : null;
  const threshold = parsedThreshold && parsedThreshold.gt(0)
    ? parsedThreshold
    : new Decimal(RECURRING_EXPENSE_VARIANCE_SPIKE_PERCENT);

  // Track (accountCode, partyId) pairs claimed by active party-scoped templates so un-scoped
  // templates on the same expense account do not double-count those vendor-specific bills.
  const claimedAccountParties = new Set<string>();
  for (const t of params.templates) {
    if (t.active && t.partyId !== null) {
      claimedAccountParties.add(`${t.expenseAccount}::${t.partyId}`);
    }
  }

  const byAccountAndParty = new Map<string, DecimalValue>();
  const byAccountUnclaimed = new Map<string, DecimalValue>();

  for (const line of params.postedLines) {
    const net = parseDecimal(line.netAmount);
    if (line.partyId !== null) {
      const pairKey = `${line.accountCode}::${line.partyId}`;
      byAccountAndParty.set(pairKey, (byAccountAndParty.get(pairKey) ?? new Decimal(0)).plus(net));
      if (!claimedAccountParties.has(pairKey)) {
        byAccountUnclaimed.set(line.accountCode, (byAccountUnclaimed.get(line.accountCode) ?? new Decimal(0)).plus(net));
      }
    } else {
      byAccountUnclaimed.set(line.accountCode, (byAccountUnclaimed.get(line.accountCode) ?? new Decimal(0)).plus(net));
    }
  }

  // Group active templates by matching key so multiple templates sharing (expenseAccount, partyId)
  // or unscoped expenseAccount allocate the group's posted pool once instead of double-counting it.
  const templateGroupKey = (t: RecurringExpenseVarianceTemplateInput): string =>
    t.partyId !== null ? `${t.expenseAccount}::${t.partyId}` : `${t.expenseAccount}::__unscoped__`;

  const activeGroups = new Map<string, RecurringExpenseVarianceTemplateInput[]>();
  for (const template of params.templates) {
    if (!template.active) continue;
    const key = templateGroupKey(template);
    const list = activeGroups.get(key);
    if (list) list.push(template);
    else activeGroups.set(key, [template]);
  }

  const allocatedPostedById = new Map<string, DecimalValue>();
  for (const [key, group] of activeGroups.entries()) {
    const first = group[0]!;
    const groupPosted =
      first.partyId !== null
        ? (byAccountAndParty.get(key) ?? new Decimal(0))
        : (byAccountUnclaimed.get(first.expenseAccount) ?? new Decimal(0));

    if (group.length === 1) {
      allocatedPostedById.set(first.id, groupPosted);
      continue;
    }

    let groupExpected = new Decimal(0);
    for (const t of group) {
      const exp = parseDecimal(t.amount);
      if (exp.gt(0)) groupExpected = groupExpected.plus(exp);
    }

    let allocatedSoFar = new Decimal(0);
    for (let i = 0; i < group.length; i += 1) {
      const t = group[i]!;
      if (i === group.length - 1) {
        allocatedPostedById.set(t.id, groupPosted.minus(allocatedSoFar));
      } else {
        const share = groupExpected.gt(0)
          ? groupPosted.mul(parseDecimal(t.amount)).div(groupExpected).toDecimalPlaces(4)
          : groupPosted.div(group.length).toDecimalPlaces(4);
        allocatedPostedById.set(t.id, share);
        allocatedSoFar = allocatedSoFar.plus(share);
      }
    }
  }

  let activeCount = 0;
  let missingBillCount = 0;
  let priceSpikeCount = 0;
  let onTrackCount = 0;
  let actionableAccrualCount = 0;
  let totalExpected = new Decimal(0);
  let totalPosted = new Decimal(0);
  let totalMissing = new Decimal(0);
  let totalSpikeExcess = new Decimal(0);

  const items: RecurringExpenseVarianceItem[] = [];

  for (const template of params.templates) {
    const expected = parseDecimal(template.amount);
    if (!template.active) {
      items.push({
        templateId: template.id,
        label: template.label,
        category: template.category,
        voucherType: template.voucherType,
        expenseAccount: template.expenseAccount,
        cashAccount: template.cashAccount,
        partyId: template.partyId,
        partyName: template.partyName,
        dayOfMonth: template.dayOfMonth,
        voucherDate: template.voucherDate,
        generationStatus: template.generationStatus,
        proposalId: template.proposalId,
        expectedAmount: canonicalDecimal(expected),
        postedAmount: '0',
        varianceAmount: '0',
        variancePercent: null,
        status: 'inactive',
        accrualNeeded: false,
      });
      continue;
    }

    activeCount += 1;
    totalExpected = totalExpected.plus(expected);

    const posted = allocatedPostedById.get(template.id) ?? new Decimal(0);
    totalPosted = totalPosted.plus(posted);

    const variance = posted.minus(expected);
    let status: RecurringExpenseVarianceStatus;
    let variancePercent: string | null;

    if (posted.isZero()) {
      status = 'missing_bill';
      variancePercent = expected.gt(0) ? '-100.0' : null;
      missingBillCount += 1;
      if (expected.gt(0)) {
        totalMissing = totalMissing.plus(expected);
      }
    } else if (posted.lt(0)) {
      // Net credit/refund posted on this account in the month: preserve exact negative posted
      // amount in totals and do not misclassify as a missing bill or propose a duplicate draft.
      status = 'on_track';
      variancePercent = expected.gt(0) ? formatPercent(variance.div(expected).mul(100)) : null;
      onTrackCount += 1;
    } else if (expected.lte(0)) {
      // Safe zero-baseline handling: never divide by zero.
      status = 'price_spike';
      variancePercent = null;
      priceSpikeCount += 1;
      totalSpikeExcess = totalSpikeExcess.plus(posted);
    } else {
      const pct = variance.div(expected).mul(100);
      variancePercent = formatPercent(pct);
      if (pct.gt(threshold)) {
        status = 'price_spike';
        priceSpikeCount += 1;
        totalSpikeExcess = totalSpikeExcess.plus(variance);
      } else {
        status = 'on_track';
        onTrackCount += 1;
      }
    }

    const accrualNeeded = status === 'missing_bill' && template.generationStatus !== 'approved';
    if (accrualNeeded && (template.generationStatus === 'not_generated' || template.generationStatus === 'rejected')) {
      actionableAccrualCount += 1;
    }

    items.push({
      templateId: template.id,
      label: template.label,
      category: template.category,
      voucherType: template.voucherType,
      expenseAccount: template.expenseAccount,
      cashAccount: template.cashAccount,
      partyId: template.partyId,
      partyName: template.partyName,
      dayOfMonth: template.dayOfMonth,
      voucherDate: template.voucherDate,
      generationStatus: template.generationStatus,
      proposalId: template.proposalId,
      expectedAmount: canonicalDecimal(expected),
      postedAmount: canonicalDecimal(posted),
      varianceAmount: canonicalDecimal(variance),
      variancePercent,
      status,
      accrualNeeded,
    });
  }

  items.sort((a, b) => {
    const rankDiff = STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (rankDiff !== 0) return rankDiff;
    if (a.dayOfMonth !== b.dayOfMonth) return a.dayOfMonth - b.dayOfMonth;
    return a.templateId.localeCompare(b.templateId);
  });

  return {
    month: params.month,
    spikeThresholdPercent: canonicalDecimal(threshold),
    activeCount,
    missingBillCount,
    priceSpikeCount,
    onTrackCount,
    actionableAccrualCount,
    totalExpectedAmount: canonicalDecimal(totalExpected),
    totalPostedAmount: canonicalDecimal(totalPosted),
    totalMissingAmount: canonicalDecimal(totalMissing),
    totalSpikeExcessAmount: canonicalDecimal(totalSpikeExcess),
    items,
  };
}

/** Neutralizes spreadsheet formula injection (including after leading whitespace or invisible Unicode chars). */
export function neutralizeRecurringCsvFormula(raw: string): string {
  if (raw === '') return '';
  if (SAFE_SIGNED_DECIMAL_RE.test(raw)) return raw;
  const stripped = raw.replace(LEADING_WHITESPACE_AND_INVISIBLE_RE, '');
  if (FORMULA_INJECTION_PREFIX_RE.test(raw) || FORMULA_INJECTION_PREFIX_RE.test(stripped)) {
    return `'${raw}`;
  }
  return raw;
}

/** Escapes a single CSV cell per RFC 4180 after formula neutralization. */
export function escapeRecurringCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeRecurringCsvFormula(raw ?? '');
  if (safe.includes('"') || safe.includes(',') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

export interface RecurringExpenseVarianceCsvHeaders {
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
}

export interface RecurringExpenseVarianceCsvLabels {
  headers?: Partial<RecurringExpenseVarianceCsvHeaders> | undefined;
  categoryLabel?: ((category: ExpenseBudgetCategory) => string) | undefined;
  statusLabel?: ((status: RecurringExpenseVarianceStatus) => string) | undefined;
  draftStatusLabel?: ((status: RecurringExpenseGenerationStatus) => string) | undefined;
}

const DEFAULT_CSV_HEADERS: RecurringExpenseVarianceCsvHeaders = {
  month: 'Month',
  template: 'Recurring expense',
  category: 'Category',
  account: 'Expense account',
  supplier: 'Supplier',
  currency: 'Currency',
  expectedAmount: 'Expected amount',
  postedAmount: 'Posted amount',
  varianceAmount: 'Variance amount',
  variancePercent: 'Variance (%)',
  status: 'Variance status',
  draftStatus: 'Draft status',
  dueDate: 'Expected date',
};

/** Builds a formula-safe UTF-8 BOM RFC 4180 CRLF CSV report for recurring operating expense variance. */
export function buildRecurringExpenseVarianceCsv(params: {
  summary: RecurringExpenseVarianceSummary;
  bookCurrency?: string | null | undefined;
  labels?: RecurringExpenseVarianceCsvLabels | undefined;
}): string {
  const rawCurrency = params.bookCurrency?.trim().toUpperCase();
  const currency = rawCurrency && ISO_CURRENCY_RE.test(rawCurrency) ? rawCurrency : 'VND';
  const h: RecurringExpenseVarianceCsvHeaders = {
    ...DEFAULT_CSV_HEADERS,
    ...params.labels?.headers,
  };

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
      .map(escapeRecurringCsvCell)
      .join(','),
  ];

  for (const item of params.summary.items) {
    const categoryText = params.labels?.categoryLabel ? params.labels.categoryLabel(item.category) : item.category;
    const statusText = params.labels?.statusLabel ? params.labels.statusLabel(item.status) : item.status;
    const draftText = params.labels?.draftStatusLabel
      ? params.labels.draftStatusLabel(item.generationStatus)
      : item.generationStatus;

    rows.push(
      [
        params.summary.month,
        item.label,
        categoryText,
        item.expenseAccount,
        item.partyName ?? '',
        currency,
        item.expectedAmount,
        item.postedAmount,
        item.varianceAmount,
        item.variancePercent ?? '',
        statusText,
        draftText,
        item.voucherDate,
      ]
        .map(escapeRecurringCsvCell)
        .join(','),
    );
  }

  return `${RECURRING_EXPENSE_CSV_UTF8_BOM}${rows.join('\r\n')}\r\n`;
}
