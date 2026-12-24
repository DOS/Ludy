// SPDX-License-Identifier: AGPL-3.0-only
// Pure TS models, RBAC gating, input builders, VN + Global decimal-safe preview formatters,
// deterministic Ly fallback brief, salary-free staff projection, and error classification for
// Stage 43 S43-4 Mobile Job & Pay Changes + Lifecycle Timeline (issue #12521).
// Uses @ludy/client types only (zero workspace contract or l10n package imports).

import type { LudyClient } from '@ludy/client';
import type { MessageKey } from '../../i18n.ts';
import type { Locale } from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  DEFAULT_HR_CURRENCY,
  formatHrMoney,
  formatHrMoneyOrZero,
  formatSignedHrMoneyDelta,
  getHrCurrencyMinorUnits,
  isGlobalHrPack,
  resolveHrCurrency,
  resolveHrLocalizationPack,
} from './currency.ts';
import {
  classifyHrActionError,
  formatDecimalString,
  hrFailureMessageKey,
  vietnamTodayDate,
  type HrActionFailureReason,
  type HrSelfProfile,
} from './model.ts';
import type { JobPayChangeCachePurgeTrigger } from './hr-query-cache.ts';

export type HrJobPayChangePreviewInput = Parameters<LudyClient['hr']['jobPayChange']['preview']>[0];
export type HrJobPayChangePreviewResult = Awaited<
  ReturnType<LudyClient['hr']['jobPayChange']['preview']>
>;
export type HrJobPayChangeSnapshotFigure = HrJobPayChangePreviewResult['before'];
export type HrJobPayChangeRiskFinding = HrJobPayChangePreviewResult['riskFindings'][number];

export type HrJobPayChangeCreateInput = Parameters<LudyClient['hr']['jobPayChange']['create']>[0];
export type HrJobPayChangeView = Awaited<ReturnType<LudyClient['hr']['jobPayChange']['create']>>;
export type HrJobPayChangeApproveInput = Parameters<LudyClient['hr']['jobPayChange']['approve']>[0];
export type HrJobPayChangeRejectInput = Parameters<LudyClient['hr']['jobPayChange']['reject']>[0];
export type HrJobPayChangeCancelInput = Parameters<LudyClient['hr']['jobPayChange']['cancel']>[0];
export type HrJobPayChangeApplyDueInput = Parameters<
  LudyClient['hr']['jobPayChange']['applyDue']
>[0];
export type HrJobPayChangeApplyDueResult = Awaited<
  ReturnType<LudyClient['hr']['jobPayChange']['applyDue']>
>;
export type HrJobPayChangeListInput = Parameters<LudyClient['hr']['jobPayChange']['list']>[0];
export type HrJobPayChangeListResult = Awaited<
  ReturnType<LudyClient['hr']['jobPayChange']['list']>
>;
export type HrJobPayChangeBriefAsk = Parameters<LudyClient['hr']['jobPayChange']['brief']>[0];
export type HrJobPayChangeBriefResult = Awaited<
  ReturnType<LudyClient['hr']['jobPayChange']['brief']>
>;
export type HrJobPayChangeCheck = HrJobPayChangeBriefResult['checks'][number];
export type HrJobPayChangeBriefAiReason = HrJobPayChangeBriefResult['ai']['reason'];

export type HrTimelineAsk = Parameters<LudyClient['hr']['timeline']['get']>[0];
export type HrTimelineResult = Awaited<ReturnType<LudyClient['hr']['timeline']['get']>>;
export type HrTimelineEvent = HrTimelineResult['events'][number];

export type HrJobPayEmployeeListResult = Awaited<
  ReturnType<LudyClient['hr']['payroll']['employees']['list']>
>;
export type HrJobPayEmployeeSummary = HrJobPayEmployeeListResult[number];
export type HrJobPayDepartmentListResult = Awaited<
  ReturnType<LudyClient['hr']['departments']['list']>
>;
export type HrJobPayDepartmentOption = HrJobPayDepartmentListResult[number];
export type HrJobPayWorkLocationListResult = Awaited<
  ReturnType<LudyClient['hr']['workLocations']['list']>
>;
export type HrJobPayWorkLocationOption = HrJobPayWorkLocationListResult['locations'][number];

export const HR_JOB_PAY_CHANGE_KINDS = [
  'raise',
  'promotion',
  'transfer',
  'title_change',
  'manager_change',
  'location_change',
  'pay_adjustment',
  'probation_conversion',
] as const;
export type HrJobPayChangeKind = (typeof HR_JOB_PAY_CHANGE_KINDS)[number];

export const HR_JOB_PAY_CHANGE_STATUSES = [
  'pending_approval',
  'scheduled',
  'applied',
  'cancelled',
  'rejected',
] as const;
export type HrJobPayChangeStatus = (typeof HR_JOB_PAY_CHANGE_STATUSES)[number];

export const HR_JOB_PAY_CHANGE_QUEUE_FILTERS = [
  'all',
  ...HR_JOB_PAY_CHANGE_STATUSES,
] as const;
export type HrJobPayChangeQueueFilter = (typeof HR_JOB_PAY_CHANGE_QUEUE_FILTERS)[number];

export const HR_JOB_PAY_CHANGE_PAY_BASES = ['monthly', 'hourly', 'piece_rate'] as const;
export type HrJobPayChangePayBasis = (typeof HR_JOB_PAY_CHANGE_PAY_BASES)[number];

export const HR_JOB_PAY_CHANGE_RISK_CODES = [
  'below_regional_min_wage',
  'locked_payroll_month_conflict',
  'extreme_pay_delta',
  'mid_month_effective_proration',
  'pay_reduction',
] as const;
export type HrJobPayChangeRiskCode = (typeof HR_JOB_PAY_CHANGE_RISK_CODES)[number];

export const HR_JOB_PAY_CHANGE_CHECK_CODES = [
  'mid_month_effective_date',
  'vn_bhxh_ceiling_or_min_wage',
  'probation_or_contract_conflict',
  'reporting_hierarchy_risk',
  'large_compensation_delta',
] as const;
export type HrJobPayChangeCheckCode = (typeof HR_JOB_PAY_CHANGE_CHECK_CODES)[number];

export const HR_JOB_PAY_CHANGE_BRIEF_AI_REASONS = [
  'ok',
  'off',
  'budget',
  'rate_limited',
  'refused',
  'unavailable',
  'not_requested',
] as const;

export const HR_TIMELINE_EVENT_KINDS = [
  'employment_started',
  'probation_reviewed',
  'addendum_issued',
  'job_pay_change',
  'recognition_discipline',
  'offboarding',
] as const;
export type HrTimelineEventKind = (typeof HR_TIMELINE_EVENT_KINDS)[number];

export const HR_TIMELINE_FILTER_CATEGORIES = [
  'all',
  'employment_started',
  'probation_reviewed',
  'job_pay_change',
  'addendum_issued',
  'recognition_discipline',
  'offboarding',
] as const;
export type HrTimelineFilterCategory = (typeof HR_TIMELINE_FILTER_CATEGORIES)[number];

export const HR_JOB_PAY_JOB_TITLE_MAX = 160;
export const HR_JOB_PAY_REASON_CODE_MAX = 64;
export const HR_JOB_PAY_NOTE_MAX = 1000;
export const HR_JOB_PAY_ADDENDUM_NUMBER_MAX = 80;
export const HR_JOB_PAY_ADDENDUM_SUMMARY_MAX = 2000;
export const HR_JOB_PAY_LIST_DEFAULT_LIMIT = 200;

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const STAGE43_MONEY_RE = /^\d{1,16}(\.\d{1,4})?$/;

/**
 * Strictly gates Stage 43 Job & Pay Change creation, preview, approval, cancellation,
 * and salary-visible lifecycle timelines to organization owners and admins.
 */
export function canManageJobPayChanges(role: OrgRole): boolean {
  return role === 'owner' || role === 'admin';
}

export function isValidLocalIsoDate(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  const match = ISO_DATE_RE.exec(trimmed);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/**
 * Computes the 1-tap "1st of next month" effective-date preset (`YYYY-MM-01`)
 * from `referenceIsoDate` (defaults to today in Vietnam time).
 */
export function firstOfNextMonthIso(referenceIsoDate?: string): string {
  const base =
    referenceIsoDate && isValidLocalIsoDate(referenceIsoDate)
      ? referenceIsoDate.trim()
      : vietnamTodayDate();
  const year = Number(base.slice(0, 4));
  const month = Number(base.slice(5, 7));
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}-01`;
}

export function resolvePayrollEffectiveMonth(effectiveOn: string): {
  payrollEffectiveMonth: string;
  isMidMonth: boolean;
} {
  const trimmed = effectiveOn.trim();
  if (!isValidLocalIsoDate(trimmed)) {
    return { payrollEffectiveMonth: '', isMidMonth: false };
  }
  const isMidMonth = trimmed.slice(8, 10) !== '01';
  if (!isMidMonth) {
    return {
      payrollEffectiveMonth: trimmed.slice(0, 7),
      isMidMonth: false,
    };
  }
  const nextFirst = firstOfNextMonthIso(trimmed);
  return {
    payrollEffectiveMonth: nextFirst.slice(0, 7),
    isMidMonth: true,
  };
}

/**
 * Selects the decimal rate matching the specified pay basis so hourly/piece-rate
 * rows never display a stale `baseWage` snapshot as the before/after figure.
 */
export function resolvePayRateForBasis(
  basis: HrJobPayChangePayBasis | null | undefined,
  rates: {
    baseWage?: string | null;
    hourlyRate?: string | null;
    pieceRate?: string | null;
  },
): string | null {
  if (basis === 'hourly') return rates.hourlyRate ?? null;
  if (basis === 'piece_rate') return rates.pieceRate ?? null;
  return rates.baseWage ?? null;
}

export interface JobPayChangeRateLine {
  beforeBasis: HrJobPayChangePayBasis;
  afterBasis: HrJobPayChangePayBasis;
  beforeRaw: string | null;
  afterRaw: string | null;
  inheritedAfter?: boolean;
}

/**
 * Collects a Before/After pay line for EVERY non-null new rate column (`newBaseWage`,
 * `newHourlyRate`, `newPieceRate`) regardless of `newPayBasis`, AND for a pay-basis switch
 * whose target rate was left blank (showing the inherited stored rate), so an approval card
 * or scheduled banner can never hide a saved pay change from the reviewer. Always pairs the
 * previous pay in force (`previousPayBasis` + its active rate) with its own `beforeBasis`
 * so basis transitions never mislabel a monthly wage as hourly or show a stale unused column.
 */
export function collectJobPayChangeRateLines(
  item: Pick<
    HrJobPayChangeView,
    | 'previousPayBasis'
    | 'newPayBasis'
    | 'previousBaseWage'
    | 'newBaseWage'
    | 'previousHourlyRate'
    | 'newHourlyRate'
    | 'previousPieceRate'
    | 'newPieceRate'
  >,
): JobPayChangeRateLine[] {
  const beforeBasis: HrJobPayChangePayBasis = item.previousPayBasis ?? 'monthly';
  const beforeRaw = resolvePayRateForBasis(beforeBasis, {
    baseWage: item.previousBaseWage,
    hourlyRate: item.previousHourlyRate,
    pieceRate: item.previousPieceRate,
  });
  const lines: JobPayChangeRateLine[] = [];
  if (item.newBaseWage !== null) {
    lines.push({
      beforeBasis,
      afterBasis: 'monthly',
      beforeRaw,
      afterRaw: item.newBaseWage,
    });
  }
  if (item.newHourlyRate !== null) {
    lines.push({
      beforeBasis,
      afterBasis: 'hourly',
      beforeRaw,
      afterRaw: item.newHourlyRate,
    });
  }
  if (item.newPieceRate !== null) {
    lines.push({
      beforeBasis,
      afterBasis: 'piece_rate',
      beforeRaw,
      afterRaw: item.newPieceRate,
    });
  }
  if (
    item.newPayBasis !== null &&
    item.newPayBasis !== beforeBasis &&
    !lines.some((line) => line.afterBasis === item.newPayBasis)
  ) {
    const inheritedRate = resolvePayRateForBasis(item.newPayBasis, {
      baseWage: item.previousBaseWage,
      hourlyRate: item.previousHourlyRate,
      pieceRate: item.previousPieceRate,
    });
    lines.push({
      beforeBasis,
      afterBasis: item.newPayBasis,
      beforeRaw,
      afterRaw: inheritedRate,
      inheritedAfter: true,
    });
  }
  return lines;
}

/**
 * Normalizes a non-negative decimal string strictly according to locale (`.` thousands and `,`
 * decimal in `vi`; `,` thousands and `.` decimal in `en`) AND currency ISO 4217 minor-unit
 * precision (`getHrCurrencyMinorUnits(currency)`) BEFORE trimming trailing zeros, so grouped
 * inputs like `50.000` (VND in `en`) or `1,500` (USD in `vi`) are rejected instead of being
 * silently divided by 1000. Allows zero. Returns `null` when empty or invalid.
 */
export function normalizeStage43MoneyInput(
  raw: string | null | undefined,
  locale: Locale = 'vi',
  currency: string = DEFAULT_HR_CURRENCY,
): string | null {
  if (typeof raw !== 'string') return null;
  const stripped = raw.replace(/\s+/g, '').replace(/[₫đ]/gi, '').trim();
  if (!stripped) return null;
  if (!/^\d[\d.,]*$/.test(stripped) || /[.,]{2,}/.test(stripped) || /[.,]$/.test(stripped)) {
    return null;
  }

  const minorUnits = Math.min(4, getHrCurrencyMinorUnits(currency));
  const groupSep = locale === 'vi' ? '.' : ',';
  const decimalSep = locale === 'vi' ? ',' : '.';
  const decParts = stripped.split(decimalSep);
  if (decParts.length > 2) return null;

  const intSegment = decParts[0] ?? '';
  const fracSegment = decParts.length === 2 ? (decParts[1] ?? '') : '';
  if (!intSegment) return null;
  if (decParts.length === 2) {
    if (
      minorUnits === 0 ||
      fracSegment.length < 1 ||
      fracSegment.length > minorUnits ||
      !/^\d+$/.test(fracSegment)
    ) {
      return null;
    }
  }

  let plainInt: string;
  if (intSegment.includes(groupSep)) {
    const groups = intSegment.split(groupSep);
    const head = groups[0] ?? '';
    const validHead = head.length >= 1 && head.length <= 3 && !/^0+$/.test(head);
    if (
      !validHead ||
      !groups.slice(1).every((part) => part.length === 3 && /^\d{3}$/.test(part))
    ) {
      return null;
    }
    plainInt = groups.join('');
  } else {
    if (!/^\d+$/.test(intSegment)) return null;
    plainInt = intSegment;
  }

  const normalizedInt = plainInt.replace(/^0+(?=\d)/, '') || '0';
  const normalizedFrac = fracSegment.replace(/0+$/, '');
  const finalValue = normalizedFrac ? `${normalizedInt}.${normalizedFrac}` : normalizedInt;
  if (!STAGE43_MONEY_RE.test(finalValue)) return null;
  return finalValue;
}

/**
 * Transient `app-background` (such as MFA auth sheets or Control Center) and mounted
 * `tab-leave` (when the HR screen stays mounted under `display: 'none'` on the same
 * `(serverUrl, orgSlug, userId)` scope) purge sensitive read caches immediately, but
 * must NOT bump `mutationEpochRef` or release in-flight mutation locks (`submittingCreate` /
 * `busyChangeId`). Otherwise returning to the HR tab would drop the completion handler and
 * leave the filled form resubmittable (allowing duplicate job/pay changes or addenda).
 * Scope/session invalidations (`org-switch`, `lock`, `session-inactive`) always bump the
 * mutation epoch and wipe the draft.
 */
export function shouldBumpMutationEpochForPurgeTrigger(
  trigger: JobPayChangeCachePurgeTrigger,
): boolean {
  return trigger !== 'app-background' && trigger !== 'tab-leave';
}

/**
 * Determines whether a failed `hr.jobPayChange.brief` call should degrade gracefully
 * to `buildDeterministicJobPayChangeBrief` (transient rate-limit, network/5xx mapped to
 * `offline`, or refusal) rather than surfacing a real validation/permission/not-found error.
 */
export function shouldFallbackToDeterministicJobPayBrief(
  reason: JobPayChangeFailureReason,
): boolean {
  return reason === 'rate-limited' || reason === 'offline' || reason === 'refused';
}

export function formatJobPayMoney(
  raw: string | null | undefined,
  currency: string | null | undefined,
  locale: Locale,
): string {
  return formatHrMoneyOrZero(raw, resolveHrCurrency(currency), locale);
}

export function formatJobPayOptionalMoney(
  raw: string | null | undefined,
  currency: string | null | undefined,
  locale: Locale,
): string | null {
  if (raw === null || raw === undefined || raw.trim() === '') return null;
  const formatted = formatHrMoney(raw, resolveHrCurrency(currency), locale);
  return formatted || null;
}

export function formatJobPaySignedDelta(
  raw: string | null | undefined,
  currency: string | null | undefined,
  locale: Locale,
): string {
  return formatSignedHrMoneyDelta(raw, resolveHrCurrency(currency), locale);
}

export function formatJobPayDeltaPct(
  raw: string | null | undefined,
  locale: Locale,
): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const isNegative = trimmed.startsWith('-');
  const unsigned = isNegative || trimmed.startsWith('+') ? trimmed.slice(1) : trimmed;
  const formatted = formatDecimalString(unsigned, locale);
  if (!formatted) return null;
  if (/^0([.,]0+)?$/.test(formatted)) return '0%';
  return `${isNegative ? '-' : '+'}${formatted}%`;
}

export interface JobPayPreviewComparisonRow {
  id:
    | 'gross'
    | 'employeeDeductions'
    | 'taxWithholding'
    | 'net'
    | 'employerStatutoryCost'
    | 'totalEmployerCost';
  labelKey: MessageKey;
  before: string;
  after: string;
  delta: string;
  currency: string;
  isGlobal: boolean;
}

/**
 * Builds VN + Global adaptive Before/After comparison rows from `hr.jobPayChange.preview`
 * using BigInt decimal-string `formatHrMoney` / `formatSignedHrMoneyDelta`.
 * Guarantees zero VN statutory labels (`BHXH`/`BHYT`/`BHTN`/`TNCN`) or hardcoded `VND`
 * when `localizationPack === 'global'`.
 */
export function buildBeforeAfterComparisonRows(
  preview: HrJobPayChangePreviewResult,
  locale: Locale,
  orgBaseCurrency?: string | null,
): JobPayPreviewComparisonRow[] {
  const pack = resolveHrLocalizationPack(preview.localizationPack);
  const global = isGlobalHrPack(pack);
  const currency = resolveHrCurrency(preview.currency, orgBaseCurrency);

  return [
    {
      id: 'gross',
      labelKey: 'hr.jobPay.preview.row.gross',
      before: formatJobPayMoney(preview.before.gross, currency, locale),
      after: formatJobPayMoney(preview.after.gross, currency, locale),
      delta: formatJobPaySignedDelta(preview.deltas.gross, currency, locale),
      currency,
      isGlobal: global,
    },
    {
      id: 'employeeDeductions',
      labelKey: global
        ? 'hr.jobPay.preview.row.employeeDeductionsGlobal'
        : 'hr.jobPay.preview.row.employeeDeductionsVn',
      before: formatJobPayMoney(preview.before.employeeDeductions, currency, locale),
      after: formatJobPayMoney(preview.after.employeeDeductions, currency, locale),
      delta: formatJobPaySignedDelta(preview.deltas.employeeDeductions, currency, locale),
      currency,
      isGlobal: global,
    },
    {
      id: 'taxWithholding',
      labelKey: global ? 'hr.jobPay.preview.row.taxGlobal' : 'hr.jobPay.preview.row.taxVn',
      before: formatJobPayMoney(preview.before.taxWithholding, currency, locale),
      after: formatJobPayMoney(preview.after.taxWithholding, currency, locale),
      delta: formatJobPaySignedDelta(preview.deltas.taxWithholding, currency, locale),
      currency,
      isGlobal: global,
    },
    {
      id: 'net',
      labelKey: 'hr.jobPay.preview.row.net',
      before: formatJobPayMoney(preview.before.net, currency, locale),
      after: formatJobPayMoney(preview.after.net, currency, locale),
      delta: formatJobPaySignedDelta(preview.deltas.net, currency, locale),
      currency,
      isGlobal: global,
    },
    {
      id: 'employerStatutoryCost',
      labelKey: global
        ? 'hr.jobPay.preview.row.employerStatutoryGlobal'
        : 'hr.jobPay.preview.row.employerStatutoryVn',
      before: formatJobPayMoney(preview.before.employerStatutoryCost, currency, locale),
      after: formatJobPayMoney(preview.after.employerStatutoryCost, currency, locale),
      delta: formatJobPaySignedDelta(preview.deltas.employerStatutoryCost, currency, locale),
      currency,
      isGlobal: global,
    },
    {
      id: 'totalEmployerCost',
      labelKey: 'hr.jobPay.preview.row.totalEmployerCost',
      before: formatJobPayMoney(preview.before.totalEmployerCost, currency, locale),
      after: formatJobPayMoney(preview.after.totalEmployerCost, currency, locale),
      delta: formatJobPaySignedDelta(preview.deltas.totalEmployerCost, currency, locale),
      currency,
      isGlobal: global,
    },
  ];
}

export interface JobPayChangeDraftForm {
  employeeId: string;
  changeKind: HrJobPayChangeKind;
  effectiveOn: string;
  newJobTitle: string;
  newDepartmentId: string;
  newHomeLocationId: string;
  newManagerEmployeeId: string;
  newPayBasis: HrJobPayChangePayBasis | '';
  newBaseWage: string;
  newHourlyRate: string;
  newPieceRate: string;
  reasonCode: string;
  note: string;
  createAddendumDraft: boolean;
  addendumNumber: string;
  addendumSummary: string;
}

export function createEmptyJobPayChangeDraft(
  employeeId = '',
  effectiveOn = firstOfNextMonthIso(),
): JobPayChangeDraftForm {
  return {
    employeeId,
    changeKind: 'raise',
    effectiveOn,
    newJobTitle: '',
    newDepartmentId: '',
    newHomeLocationId: '',
    newManagerEmployeeId: '',
    newPayBasis: '',
    newBaseWage: '',
    newHourlyRate: '',
    newPieceRate: '',
    reasonCode: '',
    note: '',
    createAddendumDraft: false,
    addendumNumber: '',
    addendumSummary: '',
  };
}

/**
 * Resets the form draft after a successful create while preserving `prev.employeeId`
 * from the latest state rather than a stale closure capture.
 */
export function resetJobPayChangeDraftAfterCreate(
  prev: Pick<JobPayChangeDraftForm, 'employeeId'>,
  nextEffectiveOn: string,
): JobPayChangeDraftForm {
  return createEmptyJobPayChangeDraft(prev.employeeId, nextEffectiveOn);
}

/**
 * Filters active manager candidates for a target employee, excluding the employee
 * themselves and restricting to the same legal entity when `legalEntityId` is present
 * (preventing avoidable `HR_MANAGER_CROSS_ENTITY` rejections).
 */
export function filterManagerCandidates<
  T extends Pick<HrJobPayEmployeeSummary, 'id' | 'displayName' | 'status'> & {
    legalEntityId?: string | null;
  },
>(
  employees: readonly T[],
  targetEmployeeId: string,
  searchQuery: string,
  selectedManagerId: string,
  limit = 20,
): T[] {
  const target = employees.find((emp) => emp.id === targetEmployeeId) ?? null;
  const targetLegalEntityId = target?.legalEntityId ?? null;
  const candidates = employees.filter(
    (emp) =>
      emp.status === 'active' &&
      emp.id !== targetEmployeeId &&
      (!targetLegalEntityId || !emp.legalEntityId || emp.legalEntityId === targetLegalEntityId),
  );
  const query = searchQuery.trim().toLowerCase();
  const matched = query
    ? candidates.filter((emp) => emp.displayName.toLowerCase().includes(query))
    : candidates;
  const sliced = matched.slice(0, limit);
  if (selectedManagerId && !sliced.some((emp) => emp.id === selectedManagerId)) {
    const selected = candidates.find((emp) => emp.id === selectedManagerId);
    if (selected) return [selected, ...sliced];
  }
  return sliced;
}

/**
 * Filters department options to those belonging to the target employee's legal entity
 * when `legalEntityId` is known, preventing cross-entity `HR_DEPARTMENT_WRONG_ENTITY` errors.
 */
export function filterDepartmentsForEntity<
  T extends Pick<HrJobPayDepartmentOption, 'id' | 'name'> & { legalEntityId?: string | null },
>(departments: readonly T[], targetLegalEntityId: string | null | undefined): T[] {
  const cleanEntity = targetLegalEntityId?.trim() || null;
  if (!cleanEntity) return [...departments];
  return departments.filter((dept) => !dept.legalEntityId || dept.legalEntityId === cleanEntity);
}

export type TimelinePayDisplay =
  | { kind: 'none' }
  | { kind: 'rate-lines'; lines: JobPayChangeRateLine[] }
  | { kind: 'summary'; beforeRaw: string | null; afterRaw: string };

/**
 * Resolves pay lines for a timeline event in salary-visible mode:
 * - Returns `{ kind: 'none' }` when `salaryShown` is false.
 * - When the full `HrJobPayChangeView` (`matchedChange`) is available, returns basis-labelled
 *   `rate-lines` if it actually changed pay, or `{ kind: 'none' }` for job-only changes
 *   (never falling through to `previousPayRate -> Unassigned`).
 * - When `matchedChange` is absent, returns `{ kind: 'summary' }` ONLY when `newPayRate` is
 *   present; job-only events always carry `previousPayRate` with `newPayRate: null` and must
 *   not render a false pay change.
 */
export function resolveTimelinePayDisplay(
  event: Pick<HrTimelineEvent, 'kind' | 'metadata'>,
  matchedChange: HrJobPayChangeView | null,
  salaryShown: boolean,
): TimelinePayDisplay {
  if (!salaryShown) return { kind: 'none' };
  if (matchedChange) {
    const lines = collectJobPayChangeRateLines(matchedChange);
    return lines.length > 0 ? { kind: 'rate-lines', lines } : { kind: 'none' };
  }
  const afterRaw = event.metadata.newPayRate?.trim() || '';
  if (!afterRaw) return { kind: 'none' };
  const beforeRaw = event.metadata.previousPayRate?.trim() || null;
  return { kind: 'summary', beforeRaw, afterRaw };
}

export type JobPayChangeFailureReason =
  | HrActionFailureReason
  | 'self-approval'
  | 'manager-cycle'
  | 'manager-cross-entity'
  | 'manager-not-active'
  | 'department-invalid'
  | 'location-invalid'
  | 'locked-payroll'
  | 'not-pending'
  | 'terminal-status'
  | 'no-delta'
  | 'amount-precision'
  | 'rate-required'
  | 'employment-conflict'
  | 'addendum-synced'
  | 'rate-limited'
  | 'reject-note-required'
  | 'validation';

export function classifyJobPayChangeError(error: unknown): {
  reason: JobPayChangeFailureReason;
  code: string | null;
  status: number | null;
  message: string;
} {
  const base = classifyHrActionError(error);
  if (
    base.reason === 'kernel-step-up' ||
    base.reason === 'auth' ||
    base.reason === 'module-disabled'
  ) {
    return {
      reason: base.reason,
      code: base.code,
      status: base.status,
      message: base.message,
    };
  }
  const { code, status, message } = readErrorCodeAndStatus(error);
  if (
    code === 'HR_SELF_APPROVAL_BLOCKED' ||
    code === 'HR_SELF_APPROVAL_FORBIDDEN' ||
    code === 'SELF_APPROVAL_FORBIDDEN' ||
    code === 'HR_STAGE6B_SELF_APPROVAL' ||
    code === 'HR_LIFECYCLE_CHANGE_SELF_APPROVAL' ||
    /tự duyệt|self-approv/i.test(message)
  ) {
    return { reason: 'self-approval', code, status, message };
  }
  if (code === 'HR_MANAGER_CYCLE_DETECTED') {
    return { reason: 'manager-cycle', code, status, message };
  }
  if (code === 'HR_MANAGER_CROSS_ENTITY') {
    return { reason: 'manager-cross-entity', code, status, message };
  }
  if (code === 'HR_MANAGER_NOT_ACTIVE') {
    return { reason: 'manager-not-active', code, status, message };
  }
  if (code === 'HR_DEPARTMENT_WRONG_ENTITY' || code === 'HR_DEPARTMENT_ARCHIVED') {
    return { reason: 'department-invalid', code, status, message };
  }
  if (code === 'HR_WORK_LOCATION_WRONG_ENTITY' || code === 'HR_WORK_LOCATION_ARCHIVED') {
    return { reason: 'location-invalid', code, status, message };
  }
  if (
    code === 'HR_RUN_NOT_DRAFT' ||
    code === 'HR_PAYROLL_MONTH_LOCKED' ||
    code === 'HR_PAYROLL_RUN_LOCKED'
  ) {
    return { reason: 'locked-payroll', code, status, message };
  }
  if (code === 'HR_LIFECYCLE_CHANGE_NOT_PENDING') {
    return { reason: 'not-pending', code, status, message };
  }
  if (code === 'HR_LIFECYCLE_CHANGE_TERMINAL' || code === 'HR_LIFECYCLE_CHANGE_CLOSED') {
    return { reason: 'terminal-status', code, status, message };
  }
  if (code === 'HR_LIFECYCLE_CHANGE_NO_DELTA') {
    return { reason: 'no-delta', code, status, message };
  }
  if (code === 'HR_LIFECYCLE_CHANGE_AMOUNT_PRECISION') {
    return { reason: 'amount-precision', code, status, message };
  }
  if (code === 'HR_LIFECYCLE_CHANGE_RATE_REQUIRED') {
    return { reason: 'rate-required', code, status, message };
  }
  if (code === 'HR_LIFECYCLE_CHANGE_EMPLOYMENT_CONFLICT') {
    return { reason: 'employment-conflict', code, status, message };
  }
  if (code === 'HR_LIFECYCLE_CHANGE_ADDENDUM_SYNCED') {
    return { reason: 'addendum-synced', code, status, message };
  }
  if (
    code === 'NOT_FOUND' ||
    code === 'HR_LIFECYCLE_CHANGE_NOT_FOUND' ||
    code === 'HR_EMPLOYEE_NOT_FOUND' ||
    code === 'HR_EMPLOYMENT_NOT_FOUND' ||
    code === 'HR_MANAGER_NOT_FOUND' ||
    code === 'HR_DEPARTMENT_NOT_FOUND' ||
    status === 404
  ) {
    return { reason: 'not-found', code, status, message };
  }
  if (code === 'RATE_LIMITED' || status === 429) {
    return { reason: 'rate-limited', code, status, message };
  }
  if (code === 'VALIDATION' || status === 422 || status === 400) {
    return { reason: 'validation', code, status, message };
  }
  return {
    reason: base.reason,
    code: base.code,
    status: base.status,
    message: base.message,
  };
}

export function jobPayChangeFailureMessageKey(reason: JobPayChangeFailureReason): MessageKey {
  switch (reason) {
    case 'forbidden':
      return 'hr.jobPay.forbidden';
    case 'offline':
      return 'hr.jobPay.offlineNotice';
    case 'self-approval':
      return 'hr.jobPay.error.selfApproval';
    case 'manager-cycle':
      return 'hr.jobPay.error.managerCycle';
    case 'manager-cross-entity':
      return 'hr.jobPay.error.managerCrossEntity';
    case 'manager-not-active':
      return 'hr.jobPay.error.managerNotActive';
    case 'department-invalid':
      return 'hr.jobPay.error.departmentInvalid';
    case 'location-invalid':
      return 'hr.jobPay.error.locationInvalid';
    case 'locked-payroll':
      return 'hr.jobPay.error.lockedPayroll';
    case 'not-pending':
      return 'hr.jobPay.error.notPending';
    case 'terminal-status':
      return 'hr.jobPay.error.terminalStatus';
    case 'no-delta':
      return 'hr.jobPay.error.noDelta';
    case 'amount-precision':
      return 'hr.jobPay.error.amountPrecision';
    case 'rate-required':
      return 'hr.jobPay.error.rateRequired';
    case 'employment-conflict':
      return 'hr.jobPay.error.employmentConflict';
    case 'addendum-synced':
      return 'hr.jobPay.error.addendumSynced';
    case 'rate-limited':
      return 'hr.jobPay.error.rateLimited';
    case 'not-found':
      return 'hr.jobPay.error.notFound';
    case 'reject-note-required':
      return 'hr.jobPay.error.rejectNoteRequired';
    case 'validation':
      return 'hr.jobPay.error.validation';
    case 'refused':
      return 'hr.jobPay.error.generic';
    default:
      return hrFailureMessageKey(reason);
  }
}

function cleanTrimmedText(raw: string | null | undefined, max: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, max);
}

function cleanOptionalId(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function buildJobPayChangePreviewInput(
  draft: JobPayChangeDraftForm,
  locale: Locale = 'vi',
  currency: string = DEFAULT_HR_CURRENCY,
):
  | { ok: true; payload: HrJobPayChangePreviewInput }
  | { ok: false; reason: 'validation' | 'no-delta' | 'rate-required' } {
  const employeeId = cleanOptionalId(draft.employeeId);
  const effectiveOn = draft.effectiveOn.trim();
  if (!employeeId || !isValidLocalIsoDate(effectiveOn)) {
    return { ok: false, reason: 'validation' };
  }

  const newJobTitle = cleanTrimmedText(draft.newJobTitle, HR_JOB_PAY_JOB_TITLE_MAX);
  const newDepartmentId = cleanOptionalId(draft.newDepartmentId);
  const newHomeLocationId = cleanOptionalId(draft.newHomeLocationId);
  const newManagerEmployeeId = cleanOptionalId(draft.newManagerEmployeeId);
  const newPayBasis =
    draft.newPayBasis === 'monthly' ||
    draft.newPayBasis === 'hourly' ||
    draft.newPayBasis === 'piece_rate'
      ? draft.newPayBasis
      : undefined;

  let newBaseWage: string | undefined;
  let newHourlyRate: string | undefined;
  let newPieceRate: string | undefined;

  if (newPayBasis === undefined || newPayBasis === 'monthly') {
    if (draft.newBaseWage.trim().length > 0) {
      const parsed = normalizeStage43MoneyInput(draft.newBaseWage, locale, currency);
      if (!parsed) return { ok: false, reason: 'validation' };
      newBaseWage = parsed;
    } else if (newPayBasis === 'monthly') {
      return { ok: false, reason: 'rate-required' };
    }
  }

  if (newPayBasis === undefined || newPayBasis === 'hourly') {
    if (draft.newHourlyRate.trim().length > 0) {
      const parsed = normalizeStage43MoneyInput(draft.newHourlyRate, locale, currency);
      if (!parsed) return { ok: false, reason: 'validation' };
      newHourlyRate = parsed;
    } else if (newPayBasis === 'hourly') {
      return { ok: false, reason: 'rate-required' };
    }
  }

  if (newPayBasis === undefined || newPayBasis === 'piece_rate') {
    if (draft.newPieceRate.trim().length > 0) {
      const parsed = normalizeStage43MoneyInput(draft.newPieceRate, locale, currency);
      if (!parsed) return { ok: false, reason: 'validation' };
      newPieceRate = parsed;
    } else if (newPayBasis === 'piece_rate') {
      return { ok: false, reason: 'rate-required' };
    }
  }

  const hasAnyDelta = Boolean(
    newJobTitle ||
      newDepartmentId ||
      newHomeLocationId ||
      newManagerEmployeeId ||
      newPayBasis ||
      newBaseWage ||
      newHourlyRate ||
      newPieceRate,
  );
  if (!hasAnyDelta) {
    return { ok: false, reason: 'no-delta' };
  }

  return {
    ok: true,
    payload: {
      employeeId,
      changeKind: draft.changeKind,
      effectiveOn,
      ...(newJobTitle ? { newJobTitle } : {}),
      ...(newDepartmentId ? { newDepartmentId } : {}),
      ...(newHomeLocationId ? { newHomeLocationId } : {}),
      ...(newManagerEmployeeId ? { newManagerEmployeeId } : {}),
      ...(newPayBasis ? { newPayBasis } : {}),
      ...(newBaseWage ? { newBaseWage } : {}),
      ...(newHourlyRate ? { newHourlyRate } : {}),
      ...(newPieceRate ? { newPieceRate } : {}),
    },
  };
}

export function buildJobPayChangeCreateInput(
  draft: JobPayChangeDraftForm,
  locale: Locale = 'vi',
  currency: string = DEFAULT_HR_CURRENCY,
):
  | { ok: true; payload: HrJobPayChangeCreateInput }
  | { ok: false; reason: 'validation' | 'no-delta' | 'rate-required' } {
  const base = buildJobPayChangePreviewInput(draft, locale, currency);
  if (!base.ok) return base;

  const reasonCode = cleanTrimmedText(draft.reasonCode, HR_JOB_PAY_REASON_CODE_MAX);
  const note = cleanTrimmedText(draft.note, HR_JOB_PAY_NOTE_MAX);
  const addendumNumber = cleanTrimmedText(draft.addendumNumber, HR_JOB_PAY_ADDENDUM_NUMBER_MAX);
  const addendumSummary = cleanTrimmedText(draft.addendumSummary, HR_JOB_PAY_ADDENDUM_SUMMARY_MAX);

  return {
    ok: true,
    payload: {
      ...base.payload,
      ...(reasonCode ? { reasonCode } : {}),
      ...(note ? { note } : {}),
      ...(draft.createAddendumDraft ? { createAddendumDraft: true } : {}),
      ...(draft.createAddendumDraft && addendumNumber ? { addendumNumber } : {}),
      ...(draft.createAddendumDraft && addendumSummary ? { addendumSummary } : {}),
    },
  };
}

export function buildJobPayChangeApproveInput(params: {
  changeId: string;
  decisionNote?: string | null;
}): { ok: true; payload: HrJobPayChangeApproveInput } | { ok: false; reason: 'validation' } {
  const changeId = cleanOptionalId(params.changeId);
  if (!changeId) return { ok: false, reason: 'validation' };
  const decisionNote = cleanTrimmedText(params.decisionNote, HR_JOB_PAY_NOTE_MAX);
  return {
    ok: true,
    payload: {
      changeId,
      ...(decisionNote ? { decisionNote } : {}),
    },
  };
}

export function buildJobPayChangeRejectInput(params: {
  changeId: string;
  decisionNote: string;
}):
  | { ok: true; payload: HrJobPayChangeRejectInput }
  | { ok: false; reason: 'validation' | 'reject-note-required' } {
  const changeId = cleanOptionalId(params.changeId);
  if (!changeId) return { ok: false, reason: 'validation' };
  const decisionNote = cleanTrimmedText(params.decisionNote, HR_JOB_PAY_NOTE_MAX);
  if (!decisionNote) return { ok: false, reason: 'reject-note-required' };
  return {
    ok: true,
    payload: {
      changeId,
      decisionNote,
    },
  };
}

export function buildJobPayChangeCancelInput(params: {
  changeId: string;
  decisionNote?: string | null;
}): { ok: true; payload: HrJobPayChangeCancelInput } | { ok: false; reason: 'validation' } {
  const changeId = cleanOptionalId(params.changeId);
  if (!changeId) return { ok: false, reason: 'validation' };
  const decisionNote = cleanTrimmedText(params.decisionNote, HR_JOB_PAY_NOTE_MAX);
  return {
    ok: true,
    payload: {
      changeId,
      ...(decisionNote ? { decisionNote } : {}),
    },
  };
}

export function buildJobPayChangeApplyDueInput(params?: {
  asOfDate?: string | null;
  employeeId?: string | null;
  legalEntityId?: string | null;
  changeId?: string | null;
}): HrJobPayChangeApplyDueInput {
  const asOfDate =
    params?.asOfDate && isValidLocalIsoDate(params.asOfDate) ? params.asOfDate.trim() : undefined;
  const employeeId = cleanOptionalId(params?.employeeId);
  const legalEntityId = cleanOptionalId(params?.legalEntityId);
  const changeId = cleanOptionalId(params?.changeId);
  return {
    ...(asOfDate ? { asOfDate } : {}),
    ...(employeeId ? { employeeId } : {}),
    ...(legalEntityId ? { legalEntityId } : {}),
    ...(changeId ? { changeId } : {}),
  };
}

export function buildJobPayChangeListInput(params?: {
  employeeId?: string | null;
  legalEntityId?: string | null;
  status?: HrJobPayChangeStatus | null;
  limit?: number | null;
}): HrJobPayChangeListInput {
  const employeeId = cleanOptionalId(params?.employeeId);
  const legalEntityId = cleanOptionalId(params?.legalEntityId);
  const status = params?.status ?? undefined;
  const rawLimit = params?.limit;
  const limit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(200, Math.trunc(rawLimit)))
      : HR_JOB_PAY_LIST_DEFAULT_LIMIT;

  return {
    ...(employeeId ? { employeeId } : {}),
    ...(legalEntityId ? { legalEntityId } : {}),
    ...(status ? { status } : {}),
    limit,
  };
}

export function buildJobPayChangeBriefInput(params: {
  changeId?: string | null;
  draft?: HrJobPayChangePreviewInput | null;
  lang: Locale;
  checksOnly?: boolean;
}): { ok: true; payload: HrJobPayChangeBriefAsk } | { ok: false; reason: 'validation' } {
  const cleanId = cleanOptionalId(params.changeId);
  const hasId = Boolean(cleanId);
  const hasDraft = Boolean(params.draft);
  if (hasId === hasDraft) {
    return { ok: false, reason: 'validation' };
  }
  const lang: 'vi' | 'en' = params.lang === 'en' ? 'en' : 'vi';
  return {
    ok: true,
    payload: {
      ...(cleanId ? { changeId: cleanId } : {}),
      ...(params.draft ? { draft: params.draft } : {}),
      lang,
      ...(params.checksOnly !== undefined ? { checksOnly: params.checksOnly } : {}),
    },
  };
}

export function buildEmployeeTimelineInput(params: {
  employeeId: string;
  includeSalary: boolean;
}): { ok: true; payload: HrTimelineAsk } | { ok: false; reason: 'validation' } {
  const employeeId = cleanOptionalId(params.employeeId);
  if (!employeeId) return { ok: false, reason: 'validation' };
  return {
    ok: true,
    payload: {
      employeeId,
      includeSalary: params.includeSalary,
    },
  };
}

/**
 * 100% deterministic Ly brief fallback built solely from preview/check figures when
 * AI is off, over budget, rate-limited, refused, or temporarily unavailable.
 */
export function buildDeterministicJobPayChangeBrief(
  preview: HrJobPayChangePreviewResult,
  locale: Locale,
  reason: Exclude<HrJobPayChangeBriefAiReason, 'ok'> = 'off',
): HrJobPayChangeBriefResult {
  const vi = locale === 'vi';
  const pack = resolveHrLocalizationPack(preview.localizationPack);
  const globalPack = isGlobalHrPack(pack);
  const currency = resolveHrCurrency(preview.currency);
  const beforeGross = formatJobPayMoney(preview.before.gross, currency, locale);
  const afterGross = formatJobPayMoney(preview.after.gross, currency, locale);
  const employerDelta = formatJobPaySignedDelta(
    preview.deltas.totalEmployerCost,
    currency,
    locale,
  );

  const checks: HrJobPayChangeCheck[] = [
    {
      code: 'mid_month_effective_date',
      severity: preview.isMidMonth ? 'warn' : 'info',
      count: preview.isMidMonth ? 1 : 0,
      llmCost: 0,
      aliases: [],
      summaryVi: preview.isMidMonth
        ? `Ngày hiệu lực ${preview.effectiveOn} rơi vào giữa tháng; kỳ lương áp dụng bắt đầu từ ${preview.payrollEffectiveMonth} (có ước tính chênh lệch tỷ lệ giữa tháng).`
        : `Ngày hiệu lực ${preview.effectiveOn} trùng đầu tháng (${preview.payrollEffectiveMonth}), không cần tách tỷ lệ giữa tháng.`,
      summaryEn: preview.isMidMonth
        ? `Effective date ${preview.effectiveOn} falls mid-month; payroll activates in ${preview.payrollEffectiveMonth} with an estimated mid-month pro-rata delta.`
        : `Effective date ${preview.effectiveOn} starts on the 1st of ${preview.payrollEffectiveMonth} with no mid-month split.`,
    },
    ...(globalPack
      ? []
      : [
          {
            code: 'vn_bhxh_ceiling_or_min_wage' as const,
            severity: (preview.riskFindings.some((f) => f.code === 'below_regional_min_wage')
              ? 'block'
              : 'info') as HrJobPayChangeCheck['severity'],
            count: preview.riskFindings.filter((f) => f.code === 'below_regional_min_wage').length,
            llmCost: 0 as const,
            aliases: [],
            summaryVi: preview.riskFindings.some((f) => f.code === 'below_regional_min_wage')
              ? 'Phát hiện mức lương mới thấp hơn mức lương tối thiểu vùng.'
              : 'Không phát hiện vi phạm lương tối thiểu vùng trong bản xem trước; trần BHXH chưa được đánh giá ở chế độ dự phòng cục bộ.',
            summaryEn: preview.riskFindings.some((f) => f.code === 'below_regional_min_wage')
              ? 'New wage is below the applicable regional minimum wage.'
              : 'No regional minimum-wage violation in preview; statutory insurance ceiling was not evaluated in local fallback.',
          },
        ]),
    {
      code: 'probation_or_contract_conflict',
      severity: preview.riskFindings.some((f) => f.code === 'locked_payroll_month_conflict')
        ? 'block'
        : 'info',
      count: preview.riskFindings.filter((f) => f.code === 'locked_payroll_month_conflict').length,
      llmCost: 0,
      aliases: [],
      summaryVi: preview.riskFindings.some((f) => f.code === 'locked_payroll_month_conflict')
        ? 'Kỳ lương áp dụng đang bị khóa hoặc đã chốt duyệt.'
        : 'Không phát hiện kỳ lương bị khóa trong bản xem trước; xung đột thử việc và hợp đồng chưa được đánh giá ở chế độ dự phòng cục bộ.',
      summaryEn: preview.riskFindings.some((f) => f.code === 'locked_payroll_month_conflict')
        ? 'Target payroll month is locked or already approved.'
        : 'No locked payroll month in preview; probation and contract conflicts were not evaluated in local fallback.',
    },
    {
      code: 'reporting_hierarchy_risk',
      severity: 'info',
      count: 0,
      llmCost: 0,
      aliases: [],
      summaryVi:
        'Cây báo cáo quản lý chưa được đánh giá ở chế độ dự phòng cục bộ; máy chủ vẫn kiểm tra vòng lặp khi gửi yêu cầu.',
      summaryEn:
        'Reporting hierarchy was not evaluated in local fallback; the server still checks for cycles on submit.',
    },
    {
      code: 'large_compensation_delta',
      severity: preview.riskFindings.some(
        (f) => f.code === 'extreme_pay_delta' || f.code === 'pay_reduction',
      )
        ? 'warn'
        : 'info',
      count: preview.riskFindings.filter(
        (f) => f.code === 'extreme_pay_delta' || f.code === 'pay_reduction',
      ).length,
      llmCost: 0,
      aliases: [],
      summaryVi: preview.riskFindings.some(
        (f) => f.code === 'extreme_pay_delta' || f.code === 'pay_reduction',
      )
        ? 'Biến động lương lớn hoặc giảm lương cần kiểm tra kỹ trước khi phê duyệt.'
        : 'Mức biến động lương nằm trong ngưỡng thông thường.',
      summaryEn: preview.riskFindings.some(
        (f) => f.code === 'extreme_pay_delta' || f.code === 'pay_reduction',
      )
        ? 'Large compensation jump or pay reduction detected; review carefully before approving.'
        : 'Compensation delta is within standard range.',
    },
  ];

  const summary = vi
    ? `Thay đổi hiệu lực ngày ${preview.effectiveOn} (kỳ lương ${preview.payrollEffectiveMonth}): Gross ${beforeGross} -> ${afterGross}, chênh lệch chi phí doanh nghiệp ${employerDelta}.`
    : `Change effective ${preview.effectiveOn} (payroll ${preview.payrollEffectiveMonth}): Gross ${beforeGross} -> ${afterGross}, employer cost delta ${employerDelta}.`;

  const highlights = checks
    .filter((c) => c.severity !== 'info')
    .map((c) => (vi ? c.summaryVi : c.summaryEn));

  const nextActions = [
    vi
      ? 'Kiểm tra lại ngày hiệu lực, mức lương và phụ lục hợp đồng trước khi xác nhận duyệt bằng MFA.'
      : 'Verify the effective date, pay terms, and optional contract addendum before MFA approval.',
  ];

  return {
    changeId: null,
    localizationPack: preview.localizationPack,
    currency,
    effectiveOn: preview.effectiveOn,
    payrollEffectiveMonth: preview.payrollEffectiveMonth,
    checks,
    summary,
    highlights,
    nextActions,
    ai: {
      ok: false,
      reason,
    },
    tainted: true,
    humanApprovalRequired: true,
  };
}

export function isSelfApprovalBlockedForChange(
  change: Pick<HrJobPayChangeView, 'createdBy' | 'employeeId'>,
  userId: string | null,
  selfEmployeeId: string | null,
): boolean {
  if (userId && change.createdBy && change.createdBy === userId) return true;
  if (selfEmployeeId && change.employeeId === selfEmployeeId) return true;
  return false;
}

/**
 * Mirrors server four-eyes + sole-owner OPC policy (`assertStage6bNotSelfApprover`):
 * - `admin` self-approval is blocked client-side and server-side.
 * - `owner` keeps Approve enabled with an advisory notice so single-owner OPCs can approve,
 *   while multi-owner/admin orgs are enforced server-side (`HR_SELF_APPROVAL_BLOCKED`).
 */
export function canSubmitApproveForRole(
  change: Pick<HrJobPayChangeView, 'createdBy' | 'employeeId'>,
  role: OrgRole,
  userId: string | null,
  selfEmployeeId: string | null,
): {
  allowed: boolean;
  showSelfApprovalNotice: boolean;
  isOwnerAdvisory: boolean;
} {
  if (!canManageJobPayChanges(role)) {
    return { allowed: false, showSelfApprovalNotice: false, isOwnerAdvisory: false };
  }
  const isSelf = isSelfApprovalBlockedForChange(change, userId, selfEmployeeId);
  if (!isSelf) {
    return { allowed: true, showSelfApprovalNotice: false, isOwnerAdvisory: false };
  }
  if (role === 'owner') {
    return { allowed: true, showSelfApprovalNotice: true, isOwnerAdvisory: true };
  }
  return { allowed: false, showSelfApprovalNotice: true, isOwnerAdvisory: false };
}

export function isClosedJobPayTimelineEvent(
  event: Pick<HrTimelineEvent, 'kind' | 'status'>,
): boolean {
  return (
    event.kind === 'job_pay_change' &&
    (event.status === 'rejected' || event.status === 'cancelled')
  );
}

export function isHrJobPayChangeStatus(raw: string): raw is HrJobPayChangeStatus {
  return (HR_JOB_PAY_CHANGE_STATUSES as readonly string[]).includes(raw);
}

const TIMELINE_CONTRACT_TYPE_KEYS: Record<string, MessageKey> = {
  indefinite: 'hr.jobPay.timeline.contractType.indefinite',
  fixed_term: 'hr.jobPay.timeline.contractType.fixed_term',
  none: 'hr.jobPay.timeline.contractType.none',
  probation: 'hr.jobPay.timeline.contractType.probation',
  seasonal: 'hr.jobPay.timeline.contractType.seasonal',
  part_time: 'hr.jobPay.timeline.contractType.part_time',
  contractor: 'hr.jobPay.timeline.contractType.contractor',
};

const TIMELINE_PROBATION_DECISION_KEYS: Record<string, MessageKey> = {
  pass: 'hr.jobPay.timeline.probationDecision.pass',
  extend: 'hr.jobPay.timeline.probationDecision.extend',
  terminate: 'hr.jobPay.timeline.probationDecision.terminate',
};

export function resolveTimelineEventTitleKey(
  event: Pick<HrTimelineEvent, 'kind' | 'title'>,
): MessageKey | null {
  if (event.kind === 'job_pay_change') {
    if ((HR_JOB_PAY_CHANGE_KINDS as readonly string[]).includes(event.title)) {
      return jobPayChangeKindMessageKey(event.title as HrJobPayChangeKind);
    }
    return null;
  }
  if (event.kind === 'employment_started') {
    return TIMELINE_CONTRACT_TYPE_KEYS[event.title] ?? null;
  }
  if (event.kind === 'probation_reviewed') {
    return TIMELINE_PROBATION_DECISION_KEYS[event.title] ?? null;
  }
  return null;
}

export function filterJobPayChanges(
  items: readonly HrJobPayChangeView[],
  filter: HrJobPayChangeQueueFilter,
): HrJobPayChangeView[] {
  if (filter === 'all') return [...items];
  return items.filter((item) => item.status === filter);
}

export function countJobPayChangesByStatus(
  items: readonly HrJobPayChangeView[],
): Record<HrJobPayChangeQueueFilter, number> {
  const counts: Record<HrJobPayChangeQueueFilter, number> = {
    all: items.length,
    pending_approval: 0,
    scheduled: 0,
    applied: 0,
    cancelled: 0,
    rejected: 0,
  };
  for (const item of items) {
    counts[item.status] += 1;
  }
  return counts;
}

export function extractUpcomingScheduledChanges(
  items: readonly HrJobPayChangeView[],
  employeeId?: string | null,
): HrJobPayChangeView[] {
  const cleanEmp = employeeId?.trim() || null;
  return items
    .filter((item) => item.status === 'scheduled' && (!cleanEmp || item.employeeId === cleanEmp))
    .sort((a, b) => a.effectiveOn.localeCompare(b.effectiveOn));
}

export function filterTimelineEvents(
  events: readonly HrTimelineEvent[],
  category: HrTimelineFilterCategory,
): HrTimelineEvent[] {
  if (category === 'all') return [...events];
  return events.filter((event) => event.kind === category);
}

// ---------------------------------------------------------------------------
// Strictly salary-free projections for staff views (never expose pay figures
// outside biometric HrPayslipsView)
// ---------------------------------------------------------------------------

export interface SalaryFreeTimelineEvent {
  id: string;
  kind: HrTimelineEventKind;
  occurredOn: string;
  title: string;
  subtitle: string | null;
  status: string;
  refId: string;
  metadata: {
    contractType?: string | null;
    previousTitle?: string | null;
    newTitle?: string | null;
    addendumNumber?: string | null;
    esignStatus?: string | null;
    changeKind?: string | null;
    reasonCode?: string | null;
    entryKind?: string | null;
    disciplineForm?: string | null;
    decision?: string | null;
    extendedUntil?: string | null;
  };
}

const PAY_SENSITIVE_SUBTITLE_RE =
  /₫|\b(VND|USD|EUR|GBP|SGD|JPY|KRW|AUD|CAD|KWD|BHD|CLF|THB|CNY|HKD|AED)\b|\b(lương|salary|wage|hourly|piece_rate|gross|net)\b/i;

const PAY_ONLY_CHANGE_KINDS = new Set<string>(['raise', 'pay_adjustment']);

/**
 * Defense-in-depth projection that strips ALL salary/pay fields (`baseWage`, `previousPayRate`,
 * `newPayRate`, `currency`) and drops pay-only change events so non-payslip views can never
 * leak compensation figures.
 */
export function projectSalaryFreeTimelineEvents(
  events: readonly HrTimelineEvent[],
): SalaryFreeTimelineEvent[] {
  const safe: SalaryFreeTimelineEvent[] = [];
  for (const ev of events) {
    const changeKind = ev.metadata.changeKind ?? null;
    const hasTitleDelta = Boolean(ev.metadata.newTitle && ev.metadata.newTitle !== ev.metadata.previousTitle);
    if (
      ev.kind === 'job_pay_change' &&
      changeKind !== null &&
      PAY_ONLY_CHANGE_KINDS.has(changeKind) &&
      !hasTitleDelta
    ) {
      continue;
    }

    const safeSubtitle =
      ev.subtitle && !PAY_SENSITIVE_SUBTITLE_RE.test(ev.subtitle) ? ev.subtitle : null;

    safe.push({
      id: ev.id,
      kind: ev.kind,
      occurredOn: ev.occurredOn,
      title: ev.title,
      subtitle: safeSubtitle,
      status: ev.status,
      refId: ev.refId,
      metadata: {
        ...(ev.metadata.contractType !== undefined ? { contractType: ev.metadata.contractType } : {}),
        ...(ev.metadata.previousTitle !== undefined ? { previousTitle: ev.metadata.previousTitle } : {}),
        ...(ev.metadata.newTitle !== undefined ? { newTitle: ev.metadata.newTitle } : {}),
        ...(ev.metadata.addendumNumber !== undefined ? { addendumNumber: ev.metadata.addendumNumber } : {}),
        ...(ev.metadata.esignStatus !== undefined ? { esignStatus: ev.metadata.esignStatus } : {}),
        ...(ev.metadata.changeKind !== undefined ? { changeKind: ev.metadata.changeKind } : {}),
        ...(ev.metadata.reasonCode !== undefined ? { reasonCode: ev.metadata.reasonCode } : {}),
        ...(ev.metadata.entryKind !== undefined ? { entryKind: ev.metadata.entryKind } : {}),
        ...(ev.metadata.disciplineForm !== undefined ? { disciplineForm: ev.metadata.disciplineForm } : {}),
        ...(ev.metadata.decision !== undefined ? { decision: ev.metadata.decision } : {}),
        ...(ev.metadata.extendedUntil !== undefined ? { extendedUntil: ev.metadata.extendedUntil } : {}),
      },
    });
  }
  return safe;
}

export interface SalaryFreeStaffMilestone {
  id: string;
  kind: 'hire' | 'current_role' | 'ended';
  date: string | null;
  labelKey: MessageKey;
  detail: string | null;
  secondaryDetail: string | null;
}

export type StaffMilestoneProfileInput = Pick<
  HrSelfProfile,
  | 'linked'
  | 'status'
  | 'hireDate'
  | 'endedOn'
  | 'jobTitle'
  | 'departmentName'
  | 'departmentManagerName'
  | 'legalEntityName'
>;

/**
 * Projects strictly salary-free job & org milestones for staff views (`HrPeopleDocsView` /
 * `HrSelfGrowthView`) directly from `HrSelfProfile` (zero pay fields, zero admin RPC calls).
 */
export function projectSalaryFreeStaffMilestones(
  profile: StaffMilestoneProfileInput,
): SalaryFreeStaffMilestone[] {
  if (!profile.linked) return [];
  const milestones: SalaryFreeStaffMilestone[] = [];

  if (profile.hireDate && isValidLocalIsoDate(profile.hireDate)) {
    milestones.push({
      id: `hire:${profile.hireDate}`,
      kind: 'hire',
      date: profile.hireDate,
      labelKey: 'hr.jobPay.staffMilestones.hired',
      detail: profile.legalEntityName ?? null,
      secondaryDetail: null,
    });
  }

  const roleParts = [profile.jobTitle, profile.departmentName].filter(
    (part): part is string => Boolean(part && part.trim().length > 0),
  );
  if (roleParts.length > 0 || profile.departmentManagerName) {
    milestones.push({
      id: 'current-role',
      kind: 'current_role',
      date: null,
      labelKey: 'hr.jobPay.staffMilestones.currentRole',
      detail: roleParts.length > 0 ? roleParts.join(' · ') : null,
      secondaryDetail: profile.departmentManagerName ?? null,
    });
  }

  if (profile.status === 'ended' && profile.endedOn && isValidLocalIsoDate(profile.endedOn)) {
    milestones.push({
      id: `ended:${profile.endedOn}`,
      kind: 'ended',
      date: profile.endedOn,
      labelKey: 'hr.jobPay.staffMilestones.ended',
      detail: null,
      secondaryDetail: null,
    });
  }

  return milestones;
}

// ---------------------------------------------------------------------------
// Label & tone helpers
// ---------------------------------------------------------------------------

export function jobPayChangeKindMessageKey(kind: HrJobPayChangeKind): MessageKey {
  switch (kind) {
    case 'raise':
      return 'hr.jobPay.kind.raise';
    case 'promotion':
      return 'hr.jobPay.kind.promotion';
    case 'transfer':
      return 'hr.jobPay.kind.transfer';
    case 'title_change':
      return 'hr.jobPay.kind.title_change';
    case 'manager_change':
      return 'hr.jobPay.kind.manager_change';
    case 'location_change':
      return 'hr.jobPay.kind.location_change';
    case 'pay_adjustment':
      return 'hr.jobPay.kind.pay_adjustment';
    case 'probation_conversion':
      return 'hr.jobPay.kind.probation_conversion';
  }
}

export function jobPayChangeStatusMessageKey(status: HrJobPayChangeStatus): MessageKey {
  switch (status) {
    case 'pending_approval':
      return 'hr.jobPay.status.pending_approval';
    case 'scheduled':
      return 'hr.jobPay.status.scheduled';
    case 'applied':
      return 'hr.jobPay.status.applied';
    case 'cancelled':
      return 'hr.jobPay.status.cancelled';
    case 'rejected':
      return 'hr.jobPay.status.rejected';
  }
}

export function jobPayChangeStatusTone(
  status: HrJobPayChangeStatus,
): 'info' | 'warn' | 'danger' | 'success' {
  switch (status) {
    case 'pending_approval':
      return 'warn';
    case 'scheduled':
      return 'info';
    case 'applied':
      return 'success';
    case 'cancelled':
      return 'info';
    case 'rejected':
      return 'danger';
  }
}

export function jobPayQueueFilterMessageKey(filter: HrJobPayChangeQueueFilter): MessageKey {
  switch (filter) {
    case 'all':
      return 'hr.jobPay.queue.all';
    case 'pending_approval':
      return 'hr.jobPay.queue.pending_approval';
    case 'scheduled':
      return 'hr.jobPay.queue.scheduled';
    case 'applied':
      return 'hr.jobPay.queue.applied';
    case 'cancelled':
      return 'hr.jobPay.queue.cancelled';
    case 'rejected':
      return 'hr.jobPay.queue.rejected';
  }
}

export function jobPayQueueFilterTabLabelKey(filter: HrJobPayChangeQueueFilter): MessageKey {
  switch (filter) {
    case 'all':
      return 'hr.jobPay.queue.tab.all';
    case 'pending_approval':
      return 'hr.jobPay.queue.tab.pending_approval';
    case 'scheduled':
      return 'hr.jobPay.queue.tab.scheduled';
    case 'applied':
      return 'hr.jobPay.queue.tab.applied';
    case 'cancelled':
      return 'hr.jobPay.queue.tab.cancelled';
    case 'rejected':
      return 'hr.jobPay.queue.tab.rejected';
  }
}

export function jobPayBasisMessageKey(basis: HrJobPayChangePayBasis): MessageKey {
  switch (basis) {
    case 'monthly':
      return 'hr.jobPay.payBasis.monthly';
    case 'hourly':
      return 'hr.jobPay.payBasis.hourly';
    case 'piece_rate':
      return 'hr.jobPay.payBasis.piece_rate';
  }
}

export function jobPayRiskFindingMessageKey(code: HrJobPayChangeRiskCode): MessageKey {
  switch (code) {
    case 'below_regional_min_wage':
      return 'hr.jobPay.preview.risk.below_regional_min_wage';
    case 'locked_payroll_month_conflict':
      return 'hr.jobPay.preview.risk.locked_payroll_month_conflict';
    case 'extreme_pay_delta':
      return 'hr.jobPay.preview.risk.extreme_pay_delta';
    case 'mid_month_effective_proration':
      return 'hr.jobPay.preview.risk.mid_month_effective_proration';
    case 'pay_reduction':
      return 'hr.jobPay.preview.risk.pay_reduction';
  }
}

export function jobPayCheckCodeMessageKey(code: HrJobPayChangeCheckCode): MessageKey {
  switch (code) {
    case 'mid_month_effective_date':
      return 'hr.jobPay.ly.check.mid_month_effective_date';
    case 'vn_bhxh_ceiling_or_min_wage':
      return 'hr.jobPay.ly.check.vn_bhxh_ceiling_or_min_wage';
    case 'probation_or_contract_conflict':
      return 'hr.jobPay.ly.check.probation_or_contract_conflict';
    case 'reporting_hierarchy_risk':
      return 'hr.jobPay.ly.check.reporting_hierarchy_risk';
    case 'large_compensation_delta':
      return 'hr.jobPay.ly.check.large_compensation_delta';
  }
}

export function jobPayCheckSeverityTone(
  severity: HrJobPayChangeCheck['severity'],
): 'info' | 'warn' | 'danger' {
  if (severity === 'block') return 'danger';
  if (severity === 'warn') return 'warn';
  return 'info';
}

export function jobPayCheckSeverityMessageKey(
  severity: HrJobPayChangeCheck['severity'],
): MessageKey {
  switch (severity) {
    case 'block':
      return 'hr.jobPay.ly.severity.block';
    case 'warn':
      return 'hr.jobPay.ly.severity.warn';
    case 'info':
      return 'hr.jobPay.ly.severity.info';
  }
}

export function jobPayBriefAiReasonMessageKey(reason: HrJobPayChangeBriefAiReason): MessageKey {
  switch (reason) {
    case 'ok':
      return 'hr.jobPay.ly.aiState.ok';
    case 'not_requested':
      return 'hr.jobPay.ly.aiState.not_requested';
    case 'off':
      return 'hr.jobPay.ly.aiState.off';
    case 'budget':
      return 'hr.jobPay.ly.aiState.budget';
    case 'rate_limited':
      return 'hr.jobPay.ly.aiState.rate_limited';
    case 'refused':
      return 'hr.jobPay.ly.aiState.refused';
    case 'unavailable':
      return 'hr.jobPay.ly.aiState.unavailable';
  }
}

export function jobPayBriefAiReasonTone(reason: HrJobPayChangeBriefAiReason): 'info' | 'warn' {
  if (reason === 'ok' || reason === 'not_requested' || reason === 'off') return 'info';
  return 'warn';
}

export function timelineFilterCategoryMessageKey(category: HrTimelineFilterCategory): MessageKey {
  switch (category) {
    case 'all':
      return 'hr.jobPay.timeline.filter.all';
    case 'employment_started':
      return 'hr.jobPay.timeline.filter.employment_started';
    case 'probation_reviewed':
      return 'hr.jobPay.timeline.filter.probation_reviewed';
    case 'job_pay_change':
      return 'hr.jobPay.timeline.filter.job_pay_change';
    case 'addendum_issued':
      return 'hr.jobPay.timeline.filter.addendum_issued';
    case 'recognition_discipline':
      return 'hr.jobPay.timeline.filter.recognition_discipline';
    case 'offboarding':
      return 'hr.jobPay.timeline.filter.offboarding';
  }
}
