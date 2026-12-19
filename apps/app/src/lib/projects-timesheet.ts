// SPDX-License-Identifier: AGPL-3.0-only
// Pure client-side helpers for Wave 33D Slice 2 (#10463): VN calendar Mon-Sun week math,
// decimal.js duration parsing, keyboard cell navigation, entry lock/eligibility rules,
// and exact decimal.js Finance Invoice Draft & HR CTV Payout VND/FX preview math.
import {
  DEFAULT_TIME_ZONE,
  PROJECT_TIMESHEET_BATCH_MAX,
  PROJECT_TIME_DURATION_MAX,
  PROJECT_TIME_DURATION_MIN,
  zonedInstant,
  type ProjectBudgetCurrency,
  type ProjectMilestoneVatRate,
  type ProjectTimeApprovalStatus,
  type ProjectTimeEntry,
  type ProjectTimeHrRateSource,
  type ProjectTimeInvoiceGroupMode,
  type ProjectTimeWeeklyGridEntry,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { formatMinutesAsHours } from './projects-time.ts';

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DECIMAL_HOURS_RE = /^(\d+(?:[.,]\d{1,4})?)\s*h?$/i;
const COLON_DURATION_RE = /^(\d{1,3}):(\d{1,2})$/;
const MINUTES_SUFFIX_RE = /^(\d{1,5})\s*(?:m|min|mins|p|phut|phút)$/i;
const HOURS_MINUTES_RE = /^(\d{1,3})\s*h\s*(\d{1,2})\s*(?:m|p)?$/i;
const EXCHANGE_RATE_RE = /^\d{1,12}(?:\.\d{1,6})?$/;
const COST_RATE_RE = /^\d{1,14}(?:\.\d{1,4})?$/;

const EINVOICE_UNIT_PRICE_MAX_INT_DIGITS = 12;
const HR_PAYOUT_MAX_INT_DIGITS = 15;
const HR_PIT_THRESHOLD_VND = '2000000';
const UNASSIGNED_TASK_KEY = '__none__';

export interface CalendarDateParts {
  year: number;
  month: number;
  day: number;
}

/** Parse and strictly validate a YYYY-MM-DD real calendar date (rejects e.g. 2026-02-30). */
export function parseCalendarDate(dateStr: string): CalendarDateParts | null {
  const m = ISO_DATE_RE.exec(dateStr.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() + 1 !== month ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

/** Add signed calendar days to a YYYY-MM-DD string using pure UTC date math. */
export function addCalendarDays(dateStr: string, offsetDays: number): string {
  const parts = parseCalendarDate(dateStr);
  if (!parts) return dateStr;
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day + offsetDays))
    .toISOString()
    .slice(0, 10);
}

/** Return today's YYYY-MM-DD in the given IANA timezone (fallback Asia/Ho_Chi_Minh). */
export function todayInTimeZone(timeZone: string = DEFAULT_TIME_ZONE, now: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('sv-SE', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  } catch {
    return new Intl.DateTimeFormat('sv-SE', {
      timeZone: DEFAULT_TIME_ZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  }
}

/** Compute the Monday (YYYY-MM-DD) of the Mon-Sun week containing dateStr. */
export function mondayOfWeek(dateStr: string): string {
  const parts = parseCalendarDate(dateStr);
  if (!parts) return mondayOfWeek(todayInTimeZone(DEFAULT_TIME_ZONE));
  const dt = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  const utcDay = dt.getUTCDay(); // 0 = Sun, 1 = Mon, ..., 6 = Sat
  const offsetToMonday = utcDay === 0 ? -6 : 1 - utcDay;
  return addCalendarDays(dateStr, offsetToMonday);
}

/** Shift a week's Monday start date by signed whole weeks, always snapping to Monday. */
export function shiftWeekStart(weekStartOn: string, deltaWeeks: number): string {
  const monday = mondayOfWeek(weekStartOn);
  return addCalendarDays(monday, deltaWeeks * 7);
}

/** Return the 7 calendar dates [Mon..Sun] for the week starting on weekStartOn. */
export function buildWeekDates(weekStartOn: string): readonly string[] {
  const monday = mondayOfWeek(weekStartOn);
  const dates: string[] = [];
  for (let i = 0; i < 7; i += 1) {
    dates.push(addCalendarDays(monday, i));
  }
  return dates;
}

/** Format YYYY-MM-DD as DD/MM for compact weekly grid column headers. */
export function formatShortDayMonth(dateStr: string): string {
  const parts = parseCalendarDate(dateStr);
  if (!parts) return dateStr;
  return `${String(parts.day).padStart(2, '0')}/${String(parts.month).padStart(2, '0')}`;
}

/** Build an ISO timestamp at 09:00 local time on dateStr in timeZone for inline matrix quick-log. */
export function buildEntryStartedAtIso(dateStr: string, timeZone: string = DEFAULT_TIME_ZONE): string {
  const safeTz = timeZone.trim() || DEFAULT_TIME_ZONE;
  try {
    return new Date(zonedInstant(safeTz, dateStr, 9 * 60)).toISOString();
  } catch {
    return new Date(zonedInstant(DEFAULT_TIME_ZONE, dateStr, 9 * 60)).toISOString();
  }
}

export type DurationParseResult =
  | { ok: true; minutes: number }
  | { ok: false; reason: 'empty' | 'invalid' | 'out_of_range' };

/**
 * Parse human duration input ('1.5', '1,5', '1.5h', '1:30', '90m', '1h30m') into exact
 * integer minutes using decimal.js (ROUND_HALF_UP), bounded by [1, 14400].
 */
export function parseTimesheetDurationToMinutes(raw: string): DurationParseResult {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: false, reason: 'empty' };

  let minutes: number | null = null;

  const colonMatch = COLON_DURATION_RE.exec(trimmed);
  if (colonMatch) {
    const hrs = Number(colonMatch[1]);
    const mins = Number(colonMatch[2]);
    if (!Number.isInteger(hrs) || !Number.isInteger(mins) || mins >= 60) {
      return { ok: false, reason: 'invalid' };
    }
    minutes = hrs * 60 + mins;
  }

  if (minutes === null) {
    const hmMatch = HOURS_MINUTES_RE.exec(trimmed);
    if (hmMatch) {
      const hrs = Number(hmMatch[1]);
      const mins = Number(hmMatch[2]);
      if (!Number.isInteger(hrs) || !Number.isInteger(mins) || mins >= 60) {
        return { ok: false, reason: 'invalid' };
      }
      minutes = hrs * 60 + mins;
    }
  }

  if (minutes === null) {
    const minsMatch = MINUTES_SUFFIX_RE.exec(trimmed);
    if (minsMatch) {
      const parsed = Number(minsMatch[1]);
      if (!Number.isInteger(parsed)) return { ok: false, reason: 'invalid' };
      minutes = parsed;
    }
  }

  if (minutes === null) {
    const decMatch = DECIMAL_HOURS_RE.exec(trimmed);
    if (decMatch) {
      const normalized = decMatch[1]!.replace(',', '.');
      try {
        const decMinutes = money(normalized)
          .mul(60)
          .toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
        minutes = Number(decMinutes.toFixed(0));
      } catch {
        return { ok: false, reason: 'invalid' };
      }
    }
  }

  if (minutes === null || !Number.isInteger(minutes)) {
    return { ok: false, reason: 'invalid' };
  }
  if (minutes < PROJECT_TIME_DURATION_MIN || minutes > PROJECT_TIME_DURATION_MAX) {
    return { ok: false, reason: 'out_of_range' };
  }
  return { ok: true, minutes };
}

/** Format cell minutes for matrix display (returns '0' when zero, formatted decimal hours when positive). */
export function formatCellMinutes(minutes: number, locale: 'vi' | 'en'): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return '0';
  return formatMinutesAsHours(minutes, locale);
}

export interface TimesheetCellCoord {
  rowIndex: number;
  dayIndex: number;
}

/**
 * Pure keyboard navigation calculator across a (rowCount x dayCount) weekly timesheet matrix.
 * Returns the next target coordinate, or null when focus should stay unchanged / exit via Tab.
 */
export function moveTimesheetCell(
  coord: TimesheetCellCoord,
  key: string,
  opts: { rowCount: number; dayCount?: number | undefined; shiftKey?: boolean | undefined },
): TimesheetCellCoord | null {
  const rowCount = opts.rowCount;
  const dayCount = opts.dayCount ?? 7;
  if (rowCount <= 0 || dayCount <= 0) return null;

  const row = Math.max(0, Math.min(rowCount - 1, coord.rowIndex));
  const day = Math.max(0, Math.min(dayCount - 1, coord.dayIndex));

  switch (key) {
    case 'ArrowUp':
      return { rowIndex: Math.max(0, row - 1), dayIndex: day };
    case 'ArrowDown':
      return { rowIndex: Math.min(rowCount - 1, row + 1), dayIndex: day };
    case 'ArrowLeft':
      return { rowIndex: row, dayIndex: Math.max(0, day - 1) };
    case 'ArrowRight':
      return { rowIndex: row, dayIndex: Math.min(dayCount - 1, day + 1) };
    case 'Home':
      return { rowIndex: row, dayIndex: 0 };
    case 'End':
      return { rowIndex: row, dayIndex: dayCount - 1 };
    case 'Tab': {
      if (opts.shiftKey) {
        if (day > 0) return { rowIndex: row, dayIndex: day - 1 };
        if (row > 0) return { rowIndex: row - 1, dayIndex: dayCount - 1 };
        return null;
      }
      if (day < dayCount - 1) return { rowIndex: row, dayIndex: day + 1 };
      if (row < rowCount - 1) return { rowIndex: row + 1, dayIndex: 0 };
      return null;
    }
    default:
      return null;
  }
}

export function entryApprovalStatus(
  entry: Pick<ProjectTimeEntry, 'approvalStatus'>,
): ProjectTimeApprovalStatus {
  return entry.approvalStatus ?? 'draft';
}

/**
 * An entry is locked for edit/delete when approvalStatus !== 'draft' OR handed off to HR CTV payout
 * OR linked to a Finance draft / billed.
 */
export function isTimeEntryLockedForEdit(
  entry: Pick<
    ProjectTimeEntry,
    'approvalStatus' | 'billedAt' | 'financeDraftId' | 'hrContractorPayoutId'
  >,
): boolean {
  if (entryApprovalStatus(entry) !== 'draft') return true;
  if (entry.hrContractorPayoutId !== undefined && entry.hrContractorPayoutId !== null) return true;
  if (entry.financeDraftId !== undefined && entry.financeDraftId !== null) return true;
  if (entry.billedAt !== null) return true;
  return false;
}

/** Returns true when an entry is eligible for direct Finance draft creation (approved, billable, unbilled, positive rate). */
export function isTimeEntryEligibleForFinanceDraft(entry: ProjectTimeEntry): boolean {
  if (entry.running || entry.durationMinutes === null || entry.durationMinutes <= 0) return false;
  if (!entry.billable) return false;
  if (entryApprovalStatus(entry) !== 'approved') return false;
  if (entry.billedAt !== null) return false;
  if (entry.financeDraftId !== undefined && entry.financeDraftId !== null) return false;
  if (!entry.hourlyRate) return false;
  try {
    return money(entry.hourlyRate).greaterThan(0);
  } catch {
    return false;
  }
}

/** Returns true when an entry is eligible for HR CTV payout handoff (approved, stopped, has userId, not yet handed off). */
export function isTimeEntryEligibleForHrPayout(entry: ProjectTimeEntry): boolean {
  if (entry.running || entry.durationMinutes === null || entry.durationMinutes <= 0) return false;
  if (entryApprovalStatus(entry) !== 'approved') return false;
  if (entry.hrContractorPayoutId !== undefined && entry.hrContractorPayoutId !== null) return false;
  if (!entry.userId) return false;
  return true;
}

/** Returns true when a weekly grid entry links to a Finance draft confirmed deleted in Finance. */
export function isFinanceDraftMissingOrDeleted(
  entry: Pick<ProjectTimeWeeklyGridEntry, 'financeDraftId' | 'financeLiveStatus'>,
  financeEnabled: boolean,
): boolean {
  return (
    financeEnabled &&
    entry.financeDraftId !== null &&
    entry.financeLiveStatus?.state === 'deleted'
  );
}

export type SingleUserBatchCheckResult =
  | { ok: true; userId: string }
  | { ok: false; reason: 'empty' | 'missing_user' | 'mixed_users'; userIds: readonly string[] };

/** Enforce single-user batch rule matching Wave 33D S1 (TIME_ENTRY_MIXED_USERS). */
export function checkHrPayoutSingleUserBatch(
  entries: ReadonlyArray<Pick<ProjectTimeEntry, 'userId'>>,
): SingleUserBatchCheckResult {
  if (entries.length === 0) {
    return { ok: false, reason: 'empty', userIds: [] };
  }
  const distinct = new Set<string>();
  for (const entry of entries) {
    if (!entry.userId) {
      return { ok: false, reason: 'missing_user', userIds: [...distinct] };
    }
    distinct.add(entry.userId.toLowerCase());
  }
  if (distinct.size > 1) {
    return { ok: false, reason: 'mixed_users', userIds: [...distinct] };
  }
  return { ok: true, userId: entries[0]!.userId! };
}

/** Map VAT rate enum to decimal multiplier string for exact decimal.js arithmetic. */
export function vatRateMultiplier(vatRate: ProjectMilestoneVatRate): string {
  switch (vatRate) {
    case '8%':
      return '0.08';
    case '10%':
      return '0.10';
    case '0%':
    case 'KCT':
      return '0';
  }
}

export function isValidExchangeRateInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!EXCHANGE_RATE_RE.test(trimmed)) return false;
  try {
    return money(trimmed).greaterThan(0);
  } catch {
    return false;
  }
}

export function isValidPositiveOverrideRateInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!COST_RATE_RE.test(trimmed)) return false;
  try {
    return money(trimmed).greaterThan(0);
  } catch {
    return false;
  }
}

export type FinanceInvoicePreviewErrorCode =
  | 'empty'
  | 'batch_too_large'
  | 'missing_rate'
  | 'exchange_rate_required'
  | 'invalid_exchange_rate'
  | 'zero_vnd'
  | 'exceeds_limit';

export type FinanceInvoicePreviewResult =
  | {
      ok: true;
      entryCount: number;
      lineCount: number;
      totalMinutes: number;
      totalHours: string;
      currency: ProjectBudgetCurrency;
      totalNativeAmount: string;
      subtotalVnd: string;
      vatVnd: string;
      totalVnd: string;
      appliedExchangeRate: string | null;
    }
  | { ok: false; errorCode: FinanceInvoicePreviewErrorCode };

/**
 * Compute exact decimal.js (ROUND_HALF_UP) Finance invoice draft VND subtotal, VAT, and total preview,
 * mirroring modules/projects/src/timesheet-bridge.ts computeTimesheetInvoiceLineVnd line-for-line.
 */
export function previewFinanceInvoiceDraft(opts: {
  entries: ReadonlyArray<{
    id: string;
    taskId: string | null;
    durationMinutes: number | null;
    hourlyRate: string | null;
  }>;
  currency: ProjectBudgetCurrency;
  vatRate: ProjectMilestoneVatRate;
  groupBy: ProjectTimeInvoiceGroupMode;
  exchangeRate?: string | null | undefined;
}): FinanceInvoicePreviewResult {
  if (opts.entries.length === 0) {
    return { ok: false, errorCode: 'empty' };
  }
  if (opts.entries.length > PROJECT_TIMESHEET_BATCH_MAX) {
    return { ok: false, errorCode: 'batch_too_large' };
  }

  let rateDec: InstanceType<typeof Decimal> | null = null;
  let appliedExchangeRate: string | null = null;
  if (opts.currency !== 'VND') {
    const trimmedFx = (opts.exchangeRate ?? '').trim();
    if (!trimmedFx) {
      return { ok: false, errorCode: 'exchange_rate_required' };
    }
    if (!isValidExchangeRateInput(trimmedFx)) {
      return { ok: false, errorCode: 'invalid_exchange_rate' };
    }
    rateDec = money(trimmedFx);
    appliedExchangeRate = trimmedFx;
  }

  interface Bucket {
    entries: Array<{ durationMinutes: number; hourlyRate: string }>;
    totalMinutes: number;
  }
  const buckets: Bucket[] = [];

  if (opts.groupBy === 'entry') {
    for (const entry of opts.entries) {
      if (entry.durationMinutes === null || entry.durationMinutes <= 0 || !entry.hourlyRate) {
        return { ok: false, errorCode: 'missing_rate' };
      }
      try {
        if (money(entry.hourlyRate).lessThanOrEqualTo(0)) {
          return { ok: false, errorCode: 'missing_rate' };
        }
      } catch {
        return { ok: false, errorCode: 'missing_rate' };
      }
      buckets.push({
        entries: [{ durationMinutes: entry.durationMinutes, hourlyRate: entry.hourlyRate }],
        totalMinutes: entry.durationMinutes,
      });
    }
  } else {
    const byTask = new Map<string, Bucket>();
    for (const entry of opts.entries) {
      if (entry.durationMinutes === null || entry.durationMinutes <= 0 || !entry.hourlyRate) {
        return { ok: false, errorCode: 'missing_rate' };
      }
      try {
        if (money(entry.hourlyRate).lessThanOrEqualTo(0)) {
          return { ok: false, errorCode: 'missing_rate' };
        }
      } catch {
        return { ok: false, errorCode: 'missing_rate' };
      }
      const key = entry.taskId ?? UNASSIGNED_TASK_KEY;
      let bucket = byTask.get(key);
      if (!bucket) {
        bucket = { entries: [], totalMinutes: 0 };
        byTask.set(key, bucket);
        buckets.push(bucket);
      }
      bucket.entries.push({ durationMinutes: entry.durationMinutes, hourlyRate: entry.hourlyRate });
      bucket.totalMinutes += entry.durationMinutes;
    }
  }

  const vatMult = money(vatRateMultiplier(opts.vatRate));
  let totalMinutes = 0;
  let totalNativeDec = money('0');
  let subtotalVndDec = money('0');
  let vatVndDec = money('0');

  for (const bucket of buckets) {
    let bucketNative = money('0');
    for (const item of bucket.entries) {
      bucketNative = bucketNative.plus(
        new Decimal(item.durationMinutes).mul(money(item.hourlyRate)).div(60),
      );
    }
    const bucketNativeRounded = bucketNative.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const bucketVnd = (rateDec === null ? bucketNative : bucketNative.mul(rateDec)).toDecimalPlaces(
      0,
      Decimal.ROUND_HALF_UP,
    );
    if (bucketVnd.lessThanOrEqualTo(0)) {
      return { ok: false, errorCode: 'zero_vnd' };
    }
    if (bucketVnd.toFixed(0).length > EINVOICE_UNIT_PRICE_MAX_INT_DIGITS) {
      return { ok: false, errorCode: 'exceeds_limit' };
    }
    const bucketVat = bucketVnd.mul(vatMult).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
    totalMinutes += bucket.totalMinutes;
    totalNativeDec = totalNativeDec.plus(bucketNativeRounded);
    subtotalVndDec = subtotalVndDec.plus(bucketVnd);
    vatVndDec = vatVndDec.plus(bucketVat);
  }

  const totalVndDec = subtotalVndDec.plus(vatVndDec);
  const totalHours = new Decimal(totalMinutes)
    .div(60)
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    .toFixed(2);

  return {
    ok: true,
    entryCount: opts.entries.length,
    lineCount: buckets.length,
    totalMinutes,
    totalHours,
    currency: opts.currency,
    totalNativeAmount: totalNativeDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
    subtotalVnd: subtotalVndDec.toFixed(0),
    vatVnd: vatVndDec.toFixed(0),
    totalVnd: totalVndDec.toFixed(0),
    appliedExchangeRate,
  };
}

export type HrPayoutPreviewErrorCode =
  | 'empty'
  | 'batch_too_large'
  | 'missing_override_rate'
  | 'invalid_override_rate'
  | 'missing_entry_rate'
  | 'exchange_rate_required'
  | 'invalid_exchange_rate'
  | 'zero_vnd'
  | 'exceeds_limit';

export type HrPayoutPreviewResult =
  | {
      ok: true;
      entryCount: number;
      totalMinutes: number;
      totalHours: string;
      currency: ProjectBudgetCurrency;
      totalNativeAmount: string;
      grossVnd: string;
      appliedExchangeRate: string | null;
      reachesPitThreshold: boolean;
    }
  | { ok: false; errorCode: HrPayoutPreviewErrorCode };

/**
 * Compute exact decimal.js (ROUND_HALF_UP) gross VND preview for HR contractor (CTV) payout,
 * mirroring modules/projects/src/timesheet-bridge.ts computeContractorPayoutGrossVnd.
 */
export function previewHrContractorPayout(opts: {
  entries: ReadonlyArray<{
    durationMinutes: number | null;
    costRate?: string | null | undefined;
    hourlyRate: string | null;
  }>;
  defaultProjectCostRate?: string | null | undefined;
  rateSource: ProjectTimeHrRateSource;
  overrideHourlyRate?: string | null | undefined;
  currency: ProjectBudgetCurrency;
  exchangeRate?: string | null | undefined;
}): HrPayoutPreviewResult {
  if (opts.entries.length === 0) {
    return { ok: false, errorCode: 'empty' };
  }
  if (opts.entries.length > PROJECT_TIMESHEET_BATCH_MAX) {
    return { ok: false, errorCode: 'batch_too_large' };
  }

  let rateDec: InstanceType<typeof Decimal> | null = null;
  let appliedExchangeRate: string | null = null;
  if (opts.currency !== 'VND') {
    const trimmedFx = (opts.exchangeRate ?? '').trim();
    if (!trimmedFx) {
      return { ok: false, errorCode: 'exchange_rate_required' };
    }
    if (!isValidExchangeRateInput(trimmedFx)) {
      return { ok: false, errorCode: 'invalid_exchange_rate' };
    }
    rateDec = money(trimmedFx);
    appliedExchangeRate = trimmedFx;
  }

  let overrideDec: InstanceType<typeof Decimal> | null = null;
  if (opts.rateSource === 'override') {
    const trimmedOverride = (opts.overrideHourlyRate ?? '').trim();
    if (!trimmedOverride) {
      return { ok: false, errorCode: 'missing_override_rate' };
    }
    if (!isValidPositiveOverrideRateInput(trimmedOverride)) {
      return { ok: false, errorCode: 'invalid_override_rate' };
    }
    overrideDec = money(trimmedOverride).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  }

  let totalMinutes = 0;
  let nativeDec = money('0');

  for (const entry of opts.entries) {
    if (entry.durationMinutes === null || entry.durationMinutes <= 0) {
      return { ok: false, errorCode: 'missing_entry_rate' };
    }
    let resolvedRate: InstanceType<typeof Decimal>;
    if (opts.rateSource === 'override') {
      resolvedRate = overrideDec!;
    } else {
      const rawRate =
        opts.rateSource === 'cost_rate'
          ? (entry.costRate ?? opts.defaultProjectCostRate ?? null)
          : entry.hourlyRate;
      if (!rawRate) {
        return { ok: false, errorCode: 'missing_entry_rate' };
      }
      try {
        const parsed = money(rawRate);
        if (parsed.lessThanOrEqualTo(0)) {
          return { ok: false, errorCode: 'missing_entry_rate' };
        }
        resolvedRate = parsed.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
      } catch {
        return { ok: false, errorCode: 'missing_entry_rate' };
      }
    }

    nativeDec = nativeDec.plus(new Decimal(entry.durationMinutes).mul(resolvedRate).div(60));
    totalMinutes += entry.durationMinutes;
  }

  const totalNativeAmount = nativeDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
  const grossVndDec = (rateDec === null ? nativeDec : nativeDec.mul(rateDec)).toDecimalPlaces(
    0,
    Decimal.ROUND_HALF_UP,
  );
  if (grossVndDec.lessThanOrEqualTo(0)) {
    return { ok: false, errorCode: 'zero_vnd' };
  }
  const grossVnd = grossVndDec.toFixed(0);
  if (grossVnd.length > HR_PAYOUT_MAX_INT_DIGITS) {
    return { ok: false, errorCode: 'exceeds_limit' };
  }

  const totalHours = new Decimal(totalMinutes)
    .div(60)
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    .toFixed(2);

  return {
    ok: true,
    entryCount: opts.entries.length,
    totalMinutes,
    totalHours,
    currency: opts.currency,
    totalNativeAmount,
    grossVnd,
    appliedExchangeRate,
    reachesPitThreshold: grossVndDec.greaterThanOrEqualTo(money(HR_PIT_THRESHOLD_VND)),
  };
}
