// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic Expense Budgets EOM burn-rate pacing calculator, Recurring Fixed-Expense monthly
// and annualized commitment rollup, Global-safe local calendar date resolution, and formula-safe
// UTF-8 BOM RFC 4180 CRLF Recurring Schedule CSV export (#12786).
// Uses decimal.js (@ludy/l10n-vn) and CURRENCY_MINOR_UNITS exclusively (zero JS float money/ratio math).
import {
  CURRENCY_MINOR_UNITS,
  vietnamToday,
  type ExpenseBudgetCategory,
  type ExpenseBudgetCategoryRow,
  type RecurringExpenseGenerationStatus,
  type RecurringExpenseTemplateView,
  type RecurringExpenseVoucherType,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { sanitizeDownloadFilename } from './save-file.ts';

export const BUDGET_PACING_CSV_UTF8_BOM = '\uFEFF';

export type BudgetPacingPeriodState = 'active' | 'closed' | 'future';
export type BudgetPacingStatus = 'on_track' | 'at_risk' | 'over_budget' | 'no_cap' | 'inactive';
export type BudgetPacingCsvStatus = 'on_track' | 'at_risk_overspend' | 'over_budget' | 'no_cap' | '';

export interface BudgetRowPacing {
  category: ExpenseBudgetCategory;
  projectedEomSpend: string | null;
  projectedVariance: string | null;
  projectedPercentUsed: string | null;
  pacingStatus: BudgetPacingStatus;
  atRiskOverspend: boolean;
}

export interface BudgetPacingSummary {
  periodMonth: string;
  todayIso: string;
  currency: string;
  minorUnits: number;
  periodState: BudgetPacingPeriodState;
  isActiveMonth: boolean;
  elapsedDays: number | null;
  remainingDays: number | null;
  totalDays: number | null;
  /** Elapsed days / total days in month, rounded to 4 decimals, or null when not active month. */
  elapsedRatio: string | null;
  /** Elapsed month percentage (0.0..100.0, 1 decimal), or null when not active month. */
  elapsedPct: string | null;
  totalProjectedEom: string | null;
  totalProjectedVariance: string | null;
  totalProjectedPercentUsed: string | null;
  atRiskCount: number;
  projectedOverCount: number;
  byCategory: Readonly<Partial<Record<ExpenseBudgetCategory, BudgetRowPacing>>>;
}

export interface BudgetPacingCsvHeaders {
  elapsedPct: string;
  projectedEom: string;
  projectedVariance: string;
  pacingStatus: string;
}

export interface RecurringCommitmentSummary {
  currency: string;
  minorUnits: number;
  totalCount: number;
  activeCount: number;
  pausedCount: number;
  activeMonthlyTotal: string;
  annualizedRunRate: string;
  pausedMonthlyTotal: string;
  pendingApprovalCount: number;
  approvedCount: number;
  notGeneratedCount: number;
  rejectedCount: number;
}

export interface RecurringScheduleCsvHeaders {
  period: string;
  label: string;
  categoryCode: string;
  categoryName: string;
  voucherType: string;
  partyName: string;
  expenseAccount: string;
  cashAccount: string;
  dayOfMonth: string;
  currency: string;
  monthlyAmount: string;
  annualizedAmount: string;
  activeStatus: string;
  generationStatus: string;
  voucherDate: string;
}

export interface BuildRecurringScheduleCsvInput {
  period: string;
  currency: string;
  templates: readonly RecurringExpenseTemplateView[];
  headers: RecurringScheduleCsvHeaders;
  categoryNames: Readonly<Partial<Record<ExpenseBudgetCategory, string>>>;
  voucherTypeNames: Readonly<Partial<Record<RecurringExpenseVoucherType, string>>>;
  generationStatusNames: Readonly<Partial<Record<RecurringExpenseGenerationStatus, string>>>;
  activeStatusLabel: string;
  pausedStatusLabel: string;
}

const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);
const TWELVE = new Decimal(12);

const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const PARSEABLE_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const CANONICAL_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const YEAR_MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const CALENDAR_DATE_RE = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

// Formula-triggering prefixes including spreadsheet operators, tab, CR, and LF.
const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r\n]/;
// Leading whitespace, C0/C1 controls, format characters, and invisible Unicode fillers spreadsheets may strip.
const LEADING_FORMULA_MASK_RE =
  /^[\s\p{Cc}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/u;
// Invisible Unicode prefix immediately before a tab/CR/LF control character.
const LEADING_INVISIBLE_BEFORE_CONTROL_RE =
  /^[\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+[\t\r\n]/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;
const CSV_NEEDS_QUOTING_RE = /[",;\t\r\n]/;

export function normalizeBudgetCurrency(currency: string | null | undefined): string {
  const trimmed = currency?.trim().toUpperCase();
  return trimmed && ISO_CURRENCY_RE.test(trimmed) ? trimmed : 'VND';
}

export function minorUnitsForBudgetCurrency(currency: string | null | undefined): number {
  const code = normalizeBudgetCurrency(currency);
  return Object.hasOwn(CURRENCY_MINOR_UNITS, code) ? CURRENCY_MINOR_UNITS[code]! : 2;
}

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

function formatFixedDecimal(dec: DecimalValue, digits: number): string {
  const rounded = dec.toDecimalPlaces(digits, Decimal.ROUND_HALF_UP);
  if (rounded.isZero()) {
    return digits > 0 ? ZERO.toFixed(digits) : '0';
  }
  return rounded.toFixed(digits);
}

/**
 * Resolves today's calendar date (YYYY-MM-DD):
 * - Vietnam orgs (isGlobal === false): keeps vietnamToday(now) for 100% VN zero-regression.
 * - Global orgs (isGlobal === true): uses the browser's local calendar date so month defaults
 *   and active-month pacing match the user's own calendar rather than UTC+7.
 */
export function resolveBudgetCalendarToday(isGlobal: boolean, now: Date = new Date()): string {
  const safeNow = Number.isFinite(now.getTime()) ? now : new Date();
  if (!isGlobal) {
    return vietnamToday(safeNow);
  }
  const year = String(safeNow.getFullYear()).padStart(4, '0');
  const month = String(safeNow.getMonth() + 1).padStart(2, '0');
  const day = String(safeNow.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Returns exact number of calendar days in (year, monthNum 1..12), handling leap years. */
export function daysInCalendarMonth(year: number, monthNum: number): number {
  return new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
}

function parseCalendarDate(isoDate: string): { year: number; month: number; day: number; monthKey: string; totalDays: number } | null {
  const match = CALENDAR_DATE_RE.exec(isoDate.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const totalDays = daysInCalendarMonth(year, month);
  if (day < 1 || day > totalDays) return null;
  return {
    year,
    month,
    day,
    monthKey: `${match[1]}-${match[2]}`,
    totalDays,
  };
}

export function pacingStatusToCsvCode(status: BudgetPacingStatus): BudgetPacingCsvStatus {
  if (status === 'at_risk') return 'at_risk_overspend';
  if (status === 'over_budget') return 'over_budget';
  if (status === 'on_track') return 'on_track';
  if (status === 'no_cap') return 'no_cap';
  return '';
}

/**
 * Computes deterministic decimal.js End-of-Month (EOM) burn-rate pacing for budget categories.
 * Projects ONLY when periodMonth matches todayIso's calendar month (active month); closed past
 * months and unstarted future months never receive fabricated projections.
 */
export function computeBudgetPacingSummary(input: {
  periodMonth: string;
  todayIso: string;
  rows: readonly ExpenseBudgetCategoryRow[];
  currency: string;
}): BudgetPacingSummary {
  const currency = normalizeBudgetCurrency(input.currency);
  const minorUnits = minorUnitsForBudgetCurrency(currency);
  const periodMatch = YEAR_MONTH_RE.exec(input.periodMonth.trim());
  const parsedToday = parseCalendarDate(input.todayIso);

  const periodTotalDays = periodMatch
    ? daysInCalendarMonth(Number(periodMatch[1]), Number(periodMatch[2]))
    : null;

  const periodMonth = periodMatch ? `${periodMatch[1]}-${periodMatch[2]}` : input.periodMonth.trim();

  let periodState: BudgetPacingPeriodState = 'closed';
  if (periodMatch && parsedToday) {
    if (periodMonth === parsedToday.monthKey) {
      periodState = 'active';
    } else if (periodMonth > parsedToday.monthKey) {
      periodState = 'future';
    } else {
      periodState = 'closed';
    }
  }

  const byCategory: Partial<Record<ExpenseBudgetCategory, BudgetRowPacing>> = {};

  if (periodState !== 'active' || !parsedToday || periodTotalDays === null) {
    for (const row of input.rows) {
      byCategory[row.category] = {
        category: row.category,
        projectedEomSpend: null,
        projectedVariance: null,
        projectedPercentUsed: null,
        pacingStatus: 'inactive',
        atRiskOverspend: false,
      };
    }
    return {
      periodMonth,
      todayIso: input.todayIso,
      currency,
      minorUnits,
      periodState,
      isActiveMonth: false,
      elapsedDays: null,
      remainingDays: null,
      totalDays: periodTotalDays,
      elapsedRatio: null,
      elapsedPct: null,
      totalProjectedEom: null,
      totalProjectedVariance: null,
      totalProjectedPercentUsed: null,
      atRiskCount: 0,
      projectedOverCount: 0,
      byCategory,
    };
  }

  const elapsedDays = parsedToday.day;
  const totalDays = periodTotalDays;
  const remainingDays = totalDays - elapsedDays;
  const elapsedDec = new Decimal(elapsedDays);
  const totalDaysDec = new Decimal(totalDays);
  const elapsedRatio = formatFixedDecimal(elapsedDec.div(totalDaysDec), 4);
  const elapsedPct = formatFixedDecimal(elapsedDec.mul(HUNDRED).div(totalDaysDec), 1);

  let sumBudget = ZERO;
  let sumProjected = ZERO;
  let atRiskCount = 0;
  let projectedOverCount = 0;

  for (const row of input.rows) {
    const budgetDec = parseFiniteDecimal(row.budget);
    const actualDec = parseFiniteDecimal(row.actual);
    if (!budgetDec || !actualDec) {
      byCategory[row.category] = {
        category: row.category,
        projectedEomSpend: null,
        projectedVariance: null,
        projectedPercentUsed: null,
        pacingStatus: 'inactive',
        atRiskOverspend: false,
      };
      continue;
    }

    const projectedRaw = actualDec.lte(ZERO)
      ? ZERO
      : actualDec.mul(totalDaysDec).div(elapsedDec);
    const projectedQuantized = projectedRaw.toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
    const projectedClean = projectedQuantized.isZero() ? ZERO : projectedQuantized;
    const varianceQuantized = budgetDec.sub(projectedClean).toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
    const varianceClean = varianceQuantized.isZero() ? ZERO : varianceQuantized;

    const projectedPercentUsed = budgetDec.gt(ZERO)
      ? formatFixedDecimal(projectedClean.mul(HUNDRED).div(budgetDec), 1)
      : null;

    let pacingStatus: BudgetPacingStatus;
    if (row.status === 'over') {
      pacingStatus = 'over_budget';
    } else if (budgetDec.lte(ZERO)) {
      pacingStatus = 'no_cap';
    } else if (projectedClean.gt(budgetDec)) {
      pacingStatus = 'at_risk';
    } else {
      pacingStatus = 'on_track';
    }

    const atRiskOverspend = pacingStatus === 'at_risk';
    if (atRiskOverspend) {
      atRiskCount += 1;
    }
    if (pacingStatus === 'at_risk' || pacingStatus === 'over_budget') {
      projectedOverCount += 1;
    }

    sumBudget = sumBudget.plus(budgetDec);
    sumProjected = sumProjected.plus(projectedClean);

    byCategory[row.category] = {
      category: row.category,
      projectedEomSpend: formatFixedDecimal(projectedClean, minorUnits),
      projectedVariance: formatFixedDecimal(varianceClean, minorUnits),
      projectedPercentUsed,
      pacingStatus,
      atRiskOverspend,
    };
  }

  const totalProjectedEom = formatFixedDecimal(sumProjected, minorUnits);
  const totalProjectedVariance = formatFixedDecimal(sumBudget.sub(sumProjected), minorUnits);
  const totalProjectedPercentUsed = sumBudget.gt(ZERO)
    ? formatFixedDecimal(sumProjected.mul(HUNDRED).div(sumBudget), 1)
    : null;

  return {
    periodMonth,
    todayIso: input.todayIso,
    currency,
    minorUnits,
    periodState: 'active',
    isActiveMonth: true,
    elapsedDays,
    remainingDays,
    totalDays,
    elapsedRatio,
    elapsedPct,
    totalProjectedEom,
    totalProjectedVariance,
    totalProjectedPercentUsed,
    atRiskCount,
    projectedOverCount,
    byCategory,
  };
}

/**
 * Computes exact decimal.js active monthly fixed burn, 12-month annualized commitment run-rate,
 * paused monthly total, and active/paused template counts.
 */
export function computeRecurringCommitmentSummary(
  templates: readonly RecurringExpenseTemplateView[],
  currency: string,
): RecurringCommitmentSummary {
  const normalizedCurrency = normalizeBudgetCurrency(currency);
  const minorUnits = minorUnitsForBudgetCurrency(normalizedCurrency);

  let activeCount = 0;
  let pausedCount = 0;
  let activeMonthlyDec = ZERO;
  let pausedMonthlyDec = ZERO;
  let pendingApprovalCount = 0;
  let approvedCount = 0;
  let notGeneratedCount = 0;
  let rejectedCount = 0;

  for (const item of templates) {
    const amountDec = parseFiniteDecimal(item.amount) ?? ZERO;
    if (item.active) {
      activeCount += 1;
      activeMonthlyDec = activeMonthlyDec.plus(amountDec);
      if (item.generationStatus === 'pending_approval') pendingApprovalCount += 1;
      else if (item.generationStatus === 'approved') approvedCount += 1;
      else if (item.generationStatus === 'rejected') rejectedCount += 1;
      else notGeneratedCount += 1;
    } else {
      pausedCount += 1;
      pausedMonthlyDec = pausedMonthlyDec.plus(amountDec);
    }
  }

  const annualizedDec = activeMonthlyDec.mul(TWELVE);

  return {
    currency: normalizedCurrency,
    minorUnits,
    totalCount: templates.length,
    activeCount,
    pausedCount,
    activeMonthlyTotal: formatFixedDecimal(activeMonthlyDec, minorUnits),
    annualizedRunRate: formatFixedDecimal(annualizedDec, minorUnits),
    pausedMonthlyTotal: formatFixedDecimal(pausedMonthlyDec, minorUnits),
    pendingApprovalCount,
    approvedCount,
    notGeneratedCount,
    rejectedCount,
  };
}

/**
 * Neutralizes spreadsheet formula injection vectors including leading =, +, -, @, tab, CR, LF,
 * whitespace, and invisible Unicode controls/fillers (\p{Cf}, \p{Cc}, Hangul/Braille/tag fillers).
 */
export function neutralizeCsvFormulaText(raw: string): string {
  if (raw.length === 0) return '';
  const unmasked = raw.replace(LEADING_FORMULA_MASK_RE, '');
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.trimStart()) ||
    FORMULA_INJECTION_PREFIX_RE.test(unmasked) ||
    LEADING_INVISIBLE_BEFORE_CONTROL_RE.test(raw)
  ) {
    return `'${raw}`;
  }
  return raw;
}

function quoteCsvCell(value: string): string {
  if (CSV_NEEDS_QUOTING_RE.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

export function escapeCsvTextCell(raw: string | null | undefined): string {
  return quoteCsvCell(neutralizeCsvFormulaText(raw ?? ''));
}

export function escapeCsvDecimalCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed.length === 0) return '';
  if (CANONICAL_DECIMAL_RE.test(trimmed)) {
    return trimmed;
  }
  return escapeCsvTextCell(raw);
}

/**
 * Builds a UTF-8 BOM RFC 4180 CRLF formula-safe CSV of recurring fixed-expense templates
 * including exact decimal.js monthly amounts and 12-month annualized commitment per template.
 */
export function buildRecurringScheduleCsv(input: BuildRecurringScheduleCsvInput): string {
  const currency = normalizeBudgetCurrency(input.currency);
  const minorUnits = minorUnitsForBudgetCurrency(currency);

  const headerCells = [
    input.headers.period,
    input.headers.label,
    input.headers.categoryCode,
    input.headers.categoryName,
    input.headers.voucherType,
    input.headers.partyName,
    input.headers.expenseAccount,
    input.headers.cashAccount,
    input.headers.dayOfMonth,
    input.headers.currency,
    input.headers.monthlyAmount,
    input.headers.annualizedAmount,
    input.headers.activeStatus,
    input.headers.generationStatus,
    input.headers.voucherDate,
  ];
  const lines: string[] = [headerCells.map(escapeCsvTextCell).join(',')];

  for (const item of input.templates) {
    const amountDec = parseFiniteDecimal(item.amount);
    const monthlyFormatted = amountDec ? formatFixedDecimal(amountDec, minorUnits) : item.amount;
    const annualizedFormatted = item.active
      ? amountDec
        ? formatFixedDecimal(amountDec.mul(TWELVE), minorUnits)
        : ''
      : formatFixedDecimal(ZERO, minorUnits);

    const rowCells = [
      escapeCsvTextCell(input.period),
      escapeCsvTextCell(item.label),
      escapeCsvTextCell(item.category),
      escapeCsvTextCell(input.categoryNames[item.category] ?? item.category),
      escapeCsvTextCell(input.voucherTypeNames[item.voucherType] ?? item.voucherType),
      escapeCsvTextCell(item.partyName ?? ''),
      escapeCsvTextCell(item.expenseAccount),
      escapeCsvTextCell(item.cashAccount),
      escapeCsvDecimalCell(String(item.dayOfMonth)),
      escapeCsvTextCell(currency),
      escapeCsvDecimalCell(monthlyFormatted),
      escapeCsvDecimalCell(annualizedFormatted),
      escapeCsvTextCell(item.active ? input.activeStatusLabel : input.pausedStatusLabel),
      escapeCsvTextCell(input.generationStatusNames[item.generationStatus] ?? item.generationStatus),
      escapeCsvTextCell(item.voucherDate),
    ];
    lines.push(rowCells.join(','));
  }

  return `${BUDGET_PACING_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function recurringScheduleCsvFilename(period: string, orgSlug?: string): string {
  const cleanSlug = (orgSlug ?? '')
    .replace(INVISIBLE_FILENAME_CHARS_RE, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  const safePeriod = YEAR_MONTH_RE.test(period.trim()) ? period.trim() : 'export';
  const rawName = `${cleanSlug ? `${cleanSlug}-` : ''}recurring-expenses-${safePeriod}.csv`;
  return sanitizeDownloadFilename(rawName);
}
