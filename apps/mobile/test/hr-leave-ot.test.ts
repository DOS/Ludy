// SPDX-License-Identifier: AGPL-3.0-only
// Unit validation, BigInt decimal math, OT preview/cap/comp-off rules, scope:'mine', org-scope safety,
// and @ludy/kernel-contract Zod sync tests for mobile HRM S33-2 (issue #9480).

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { HR_LEAVE_OT_MESSAGES } from '../src/screens/hr/i18n-leave-ot.ts';
import {
  cancelHrSelfLeaveRequest,
  cancelHrSelfOvertime,
  loadHrSelfCompOffBalance,
  loadHrSelfHolidays,
  loadHrSelfLeaveBalance,
  loadHrSelfLeaveRequests,
  loadHrSelfOvertimeList,
  loadHrSelfOvertimePreview,
  submitHrSelfLeaveRequest,
  submitHrSelfOvertime,
} from '../src/screens/hr/leave-ot-actions.ts';
import {
  buildHolidayListInput,
  buildLeaveBalanceInput,
  buildLeaveRequestsListInput,
  buildLeaveSubmitInput,
  buildOvertimeListInput,
  buildOvertimePreviewInput,
  buildOvertimeSubmitInput,
  calendarSpanDays,
  canCreditOvertimeToCompOff,
  classifyLeaveOtError,
  compareDecimalStrings,
  countEffectiveWorkdaysFromHolidays,
  evaluateAnnualOvertimeCapStatus,
  filterUpcomingHolidays,
  formatHoursDecimal,
  formatLeaveDaysLabel,
  hasInsufficientCompOffBalance,
  HR_BHXH_CERT_MAX,
  HR_LEAVE_NOTE_MAX,
  HR_LEAVE_REQUEST_KINDS,
  HR_OVERTIME_DAY_TYPES,
  HR_OVERTIME_MULTIPLIER_PERCENT,
  HR_OVERTIME_NOTE_MAX,
  hrRequestsQueryKey,
  hrRequestsScopeKey,
  isBhxhLeaveKind,
  isCancellableRequestStatus,
  isOvertimePreviewSyncPending,
  isValidCalendarDate,
  leaveKindMessageKey,
  leaveOtFailureMessageKey,
  normalizeDecimalTextInput,
  overtimeDayTypeMessageKey,
  parseOvertimeHoursCenti,
  requestStatusBadgeTone,
  requestStatusMessageKey,
  resetOvertimeDateChangeState,
  stepYear,
  type HrEffectiveHolidayItem,
  type HrLeaveRequestActionResult,
  type HrLeaveRequestView,
  type HrOvertimeActionResult,
  type HrOvertimeRequestView,
  type HrSelfCompOffBalanceResult,
  type HrSelfHolidayListResult,
  type HrSelfLeaveBalanceResult,
  type HrSelfLeaveSubmitResult,
  type HrSelfOvertimeListResult,
  type HrSelfOvertimePreviewResult,
  type HrSelfOvertimeSubmitResult,
} from '../src/screens/hr/leave-ot-model.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface HrLeaveOtContractExports {
  zHrSelfLeaveRequestSubmit: ContractSchema;
  zHrSelfOvertimeSubmit: ContractSchema;
  zHrSelfOvertimePreview: ContractSchema;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const EMP_ID = '00000000-0000-4000-8000-000000000111';
const ENTITY_ID = '00000000-0000-4000-8000-000000000222';
const DEPT_ID = '00000000-0000-4000-8000-000000000333';
const REQ_ID_1 = '00000000-0000-4000-8000-000000000444';
const REQ_ID_2 = '00000000-0000-4000-8000-000000000555';

interface PackageManifest {
  exports?: Record<string, string | { default?: string; import?: string }>;
  main?: string;
}

function resolvePackageEntry(packageRelDir: string): string {
  const packageDir = join(REPO_ROOT, packageRelDir);
  const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as PackageManifest;
  const rootExport = pkg.exports?.['.'];
  const entry =
    typeof rootExport === 'string'
      ? rootExport
      : typeof rootExport === 'object' && rootExport !== null
        ? (rootExport.import ?? rootExport.default)
        : pkg.main;
  if (typeof entry !== 'string' || entry.length === 0) {
    throw new Error(`Missing package root entry in ${packageRelDir}/package.json`);
  }
  return pathToFileURL(join(packageDir, entry)).href;
}

async function loadHrContract(): Promise<HrLeaveOtContractExports> {
  const url = resolvePackageEntry('packages/kernel-contract');
  return (await import(/* @vite-ignore */ url)) as HrLeaveOtContractExports;
}

function makeCompOffBalance(
  overrides: Partial<HrSelfCompOffBalanceResult> = {},
): HrSelfCompOffBalanceResult {
  return {
    linked: true,
    employeeId: EMP_ID,
    balanceHours: '16',
    totalCreditedHours: '24',
    totalDebitedHours: '8',
    scheduledHoursPerDay: '8',
    availableLeaveDays: '2',
    entries: [],
    ...overrides,
  };
}

function makeLeaveBalance(
  overrides: Partial<HrSelfLeaveBalanceResult> = {},
): HrSelfLeaveBalanceResult {
  return {
    linked: true,
    employeeId: EMP_ID,
    year: '2026',
    category: 'standard',
    hireDate: '2021-01-01',
    endedOn: null,
    entries: [],
    balance: {
      year: '2026',
      eligibleMonths: 12,
      entitlementDays: '12',
      seniorityYears: 5,
      seniorityDays: '1',
      totalEntitlementDays: '13',
      openingDays: '1',
      takenAnnualDays: '4',
      signedBalanceDays: '10',
      remainingAnnualDays: '10',
      exceededAnnualDays: '0',
      personalPaidDays: '0',
      unpaidDaysByMonth: {},
      sicknessBhxhDays: '0',
      maternityBhxhDays: '0',
      sicknessBhxhDaysByMonth: {},
      maternityBhxhDaysByMonth: {},
      rulesUsed: [],
    },
    ...overrides,
  };
}

function makeLeaveRequest(overrides: Partial<HrLeaveRequestView> = {}): HrLeaveRequestView {
  return {
    id: REQ_ID_1,
    legalEntityId: ENTITY_ID,
    employeeId: EMP_ID,
    employeeName: 'Nguyen Van An',
    departmentId: DEPT_ID,
    departmentName: 'Engineering',
    month: '2026-12',
    startOn: '2026-12-21',
    endOn: '2026-12-22',
    kind: 'annual_leave',
    days: '2',
    status: 'pending_l1',
    reason: 'Family trip',
    decisionNote: null,
    l1ApproverUserId: null,
    l1ApproverName: null,
    l1ActedAt: null,
    finalActedBy: null,
    finalActedByName: null,
    finalActedAt: null,
    payrollLeaveEntryId: null,
    hospitalDischargeOn: null,
    bhxhCertificateNo: null,
    createdAt: '2026-12-17T02:00:00.000Z',
    updatedAt: '2026-12-17T02:00:00.000Z',
    ...overrides,
  };
}

function makeOvertimeRequest(overrides: Partial<HrOvertimeRequestView> = {}): HrOvertimeRequestView {
  return {
    id: REQ_ID_2,
    employeeId: EMP_ID,
    employeeName: 'Nguyen Van An',
    legalEntityId: ENTITY_ID,
    departmentId: DEPT_ID,
    departmentName: 'Engineering',
    month: '2026-12',
    workDate: '2026-12-19',
    hours: '3',
    dayType: 'weekend',
    isNight: false,
    creditToCompOff: true,
    multiplierPercent: 200,
    ruleStatus: 'commentary',
    ruleId: 'overtime_multiples.weekly_rest_day',
    status: 'pending_l1',
    l1ApproverUserId: null,
    l1ActedAt: null,
    finalActedBy: null,
    finalActedAt: null,
    reason: 'Release deployment',
    decisionNote: null,
    monthHoursTotal: '12',
    exceedsMonthlyCap: false,
    dayHoursTotal: '3',
    exceedsDailyCap: false,
    yearHoursTotal: '165',
    annualCapHours: 200,
    nearAnnualCap: true,
    exceedsAnnualCap: false,
    createdAt: '2026-12-17T03:00:00.000Z',
    ...overrides,
  };
}

function makeHolidaysResult(
  overrides: Partial<HrSelfHolidayListResult> = {},
): HrSelfHolidayListResult {
  const holidays: HrEffectiveHolidayItem[] = [
    {
      date: '2026-09-02',
      name: 'Quoc khanh',
      kind: 'holiday',
      source: 'statutory',
      overrideId: null,
      note: null,
    },
    {
      date: '2026-12-26',
      name: 'Lam bu tet duong lich',
      kind: 'compensatory_workday',
      source: 'org_compensatory_workday',
      overrideId: REQ_ID_1,
      note: null,
    },
    {
      date: '2026-12-31',
      name: 'Nghi cuoi nam',
      kind: 'holiday',
      source: 'org_holiday',
      overrideId: REQ_ID_2,
      note: null,
    },
  ];
  return {
    year: 2026,
    legalEntityId: ENTITY_ID,
    holidays,
    overrides: [],
    ...overrides,
  };
}

function makeOvertimePreview(
  overrides: Partial<HrSelfOvertimePreviewResult> = {},
): HrSelfOvertimePreviewResult {
  return {
    workDate: '2026-12-20',
    year: '2026',
    resolvedDayType: 'weekend',
    isHolidayOverride: false,
    isCompensatoryWorkday: false,
    holidayLabel: null,
    monthHoursTotal: '14',
    exceedsMonthlyCap: false,
    dayHoursTotal: '4',
    exceedsDailyCap: false,
    ytdApprovedHours: '150',
    ytdActiveHours: '158',
    projectedYtdHours: '162',
    annualCapHours: 200,
    percentOfCap: 81,
    nearAnnualCap: true,
    exceedsAnnualCap: false,
    ...overrides,
  };
}

describe('Mobile HR Leave & OT decimal math, date/holiday helpers, and validation', () => {
  it('validates calendar dates, spans, year stepping, and decimal formatting with BigInt math', () => {
    expect(isValidCalendarDate('2026-12-17')).toBe(true);
    expect(isValidCalendarDate('2026-02-29')).toBe(false);
    expect(isValidCalendarDate('2024-02-29')).toBe(true);
    expect(isValidCalendarDate('0000-01-01')).toBe(false);

    expect(calendarSpanDays('2026-12-17', '2026-12-17')).toBe(1);
    expect(calendarSpanDays('2026-12-17', '2026-12-20')).toBe(4);
    expect(calendarSpanDays('2026-12-20', '2026-12-17')).toBeNull();

    expect(stepYear('2026', -1)).toBe('2025');
    expect(stepYear('2026', 1)).toBe('2027');
    expect(stepYear('2020', -1)).toBe('2020');
    expect(stepYear('2100', 1)).toBe('2100');

    expect(compareDecimalStrings('10.50', '10.5')).toBe(0);
    expect(compareDecimalStrings('2.01', '2')).toBe(1);
    expect(compareDecimalStrings('1.25', '2')).toBe(-1);
    expect(compareDecimalStrings('9999999999999.99', '9999999999999.98')).toBe(1);
    expect(compareDecimalStrings('-0.5', '0.5')).toBe(-1);
    expect(compareDecimalStrings('bad', '1')).toBeNull();

    expect(normalizeDecimalTextInput('1,255', 2)).toBe('1.25');
    expect(normalizeDecimalTextInput('.5', 2)).toBe('0.5');
    expect(normalizeDecimalTextInput('12.3.4', 1)).toBe('12.3');

    expect(formatLeaveDaysLabel('1.5', 'vi')).toBe('1,5');
    expect(formatLeaveDaysLabel('10', 'en')).toBe('10');
    expect(formatHoursDecimal('1200.25', 'en')).toBe('1,200.25');
    expect(formatHoursDecimal('1200.25', 'vi')).toBe('1.200,25');
  });

  it('enforces single-month rule, endOn >= startOn, unpaid <= 1 decimal, span cap, and BHXH field gating', () => {
    expect(
      buildLeaveSubmitInput({
        startOn: '2026-12-30',
        endOn: '2027-01-02',
        kind: 'annual_leave',
        days: '2',
      }),
    ).toEqual({ ok: false, reason: 'multi-month' });

    expect(
      buildLeaveSubmitInput({
        startOn: '2026-12-18',
        endOn: '2026-12-17',
        kind: 'annual_leave',
        days: '1',
      }),
    ).toEqual({ ok: false, reason: 'end-before-start' });

    expect(
      buildLeaveSubmitInput({
        startOn: '2026-02-30',
        endOn: '2026-02-30',
        kind: 'annual_leave',
        days: '1',
      }),
    ).toEqual({ ok: false, reason: 'invalid-start-date' });

    expect(
      buildLeaveSubmitInput({
        startOn: '2026-12-17',
        endOn: '2026-12-17',
        kind: 'annual_leave',
        days: '0',
      }),
    ).toEqual({ ok: false, reason: 'invalid-days' });

    expect(
      buildLeaveSubmitInput({
        startOn: '2026-12-17',
        endOn: '2026-12-17',
        kind: 'annual_leave',
        days: '2',
      }),
    ).toEqual({ ok: false, reason: 'days-exceed-span' });

    expect(
      buildLeaveSubmitInput({
        startOn: '2026-12-17',
        endOn: '2026-12-18',
        kind: 'unpaid_leave',
        days: '1.25',
      }),
    ).toEqual({ ok: false, reason: 'unpaid-precision' });

    const validUnpaid = buildLeaveSubmitInput({
      startOn: '2026-12-17',
      endOn: '2026-12-18',
      kind: 'unpaid_leave',
      days: '1.5',
      reason: '  Personal errand  ',
    });
    expect(validUnpaid).toEqual({
      ok: true,
      payload: {
        startOn: '2026-12-17',
        endOn: '2026-12-18',
        kind: 'unpaid_leave',
        days: '1.5',
        reason: 'Personal errand',
      },
    });

    expect(
      buildLeaveSubmitInput({
        startOn: '2026-12-17',
        endOn: '2026-12-17',
        kind: 'annual_leave',
        days: '1',
        hospitalDischargeOn: '2026-12-17',
      }),
    ).toEqual({ ok: false, reason: 'bhxh-not-applicable' });

    expect(
      buildLeaveSubmitInput({
        startOn: '2026-12-17',
        endOn: '2026-12-17',
        kind: 'comp_off',
        days: '1',
        bhxhCertificateNo: 'CN-01',
      }),
    ).toEqual({ ok: false, reason: 'bhxh-not-applicable' });

    expect(
      buildLeaveSubmitInput({
        startOn: '2026-12-17',
        endOn: '2026-12-19',
        kind: 'sickness_bhxh',
        days: '2',
        hospitalDischargeOn: '2026-12-32',
      }),
    ).toEqual({ ok: false, reason: 'invalid-hospital-date' });

    expect(
      buildLeaveSubmitInput({
        startOn: '2026-12-17',
        endOn: '2026-12-19',
        kind: 'sickness_bhxh',
        days: '2',
        bhxhCertificateNo: 'x'.repeat(HR_BHXH_CERT_MAX + 1),
      }),
    ).toEqual({ ok: false, reason: 'bhxh-cert-invalid' });

    expect(
      buildLeaveSubmitInput({
        startOn: '2026-12-17',
        endOn: '2026-12-17',
        kind: 'annual_leave',
        days: '1',
        reason: 'x'.repeat(HR_LEAVE_NOTE_MAX + 1),
      }),
    ).toEqual({ ok: false, reason: 'note-invalid' });

    const validBhxh = buildLeaveSubmitInput({
      startOn: '2026-12-17',
      endOn: '2026-12-20',
      kind: 'maternity_bhxh',
      days: '4',
      hospitalDischargeOn: '2026-12-20',
      bhxhCertificateNo: '  123/CN-BHXH  ',
      reason: '  Maternity care  ',
    });
    expect(validBhxh).toEqual({
      ok: true,
      payload: {
        startOn: '2026-12-17',
        endOn: '2026-12-20',
        kind: 'maternity_bhxh',
        days: '4',
        hospitalDischargeOn: '2026-12-20',
        bhxhCertificateNo: '123/CN-BHXH',
        reason: 'Maternity care',
      },
    });
  });

  it('filters upcoming holidays, counts effective workdays, and checks comp-off balance sufficiency', () => {
    const holidays = makeHolidaysResult().holidays;
    const upcoming = filterUpcomingHolidays(holidays, '2026-12-17', 6);
    expect(upcoming.map((h) => h.date)).toEqual(['2026-12-26', '2026-12-31']);

    // 2026-12-26 is Saturday (compensatory_workday); 2026-12-27 is Sunday; 2026-12-31 is holiday.
    const metrics = countEffectiveWorkdaysFromHolidays('2026-12-26', '2026-12-31', holidays, 'mon_sat');
    expect(metrics).toEqual({
      workdays: 4,
      totalDays: 6,
      excludedHolidayCount: 1,
      compensatoryWorkdayCount: 1,
    });

    const compOff = makeCompOffBalance({ availableLeaveDays: '2' });
    expect(hasInsufficientCompOffBalance('2.5', compOff)).toBe(true);
    expect(hasInsufficientCompOffBalance('2', compOff)).toBe(false);
    expect(hasInsufficientCompOffBalance('1.5', compOff)).toBe(false);
  });

  it('validates OT hours (0, 24], weekend/holiday comp-off gating, and 200h/300h cap warnings', () => {
    expect(parseOvertimeHoursCenti('0')).toBeNull();
    expect(parseOvertimeHoursCenti('0.00')).toBeNull();
    expect(parseOvertimeHoursCenti('24.01')).toBeNull();
    expect(parseOvertimeHoursCenti('1.125')).toBeNull();
    expect(parseOvertimeHoursCenti('0.25')).toEqual({ hours: '0.25', centi: 25n });
    expect(parseOvertimeHoursCenti('24')).toEqual({ hours: '24', centi: 2400n });

    expect(canCreditOvertimeToCompOff('weekday')).toBe(false);
    expect(canCreditOvertimeToCompOff('weekend')).toBe(true);
    expect(canCreditOvertimeToCompOff('holiday')).toBe(true);

    expect(
      buildOvertimeSubmitInput({
        workDate: '2026-12-17',
        hours: '2',
        dayType: 'weekday',
        creditToCompOff: true,
      }),
    ).toEqual({ ok: false, reason: 'comp-off-day-type' });

    expect(
      buildOvertimeSubmitInput({
        workDate: '2026-12-17',
        hours: '25',
        dayType: 'weekday',
      }),
    ).toEqual({ ok: false, reason: 'invalid-hours' });

    expect(
      buildOvertimeSubmitInput({
        workDate: '2026-12-17',
        hours: '2',
        dayType: 'weekday',
        reason: 'x'.repeat(HR_OVERTIME_NOTE_MAX + 1),
      }),
    ).toEqual({ ok: false, reason: 'note-invalid' });

    expect(buildOvertimePreviewInput({ workDate: '2026-12-20' })).toEqual({
      ok: true,
      payload: { workDate: '2026-12-20' },
    });
    expect(buildOvertimePreviewInput({ workDate: '2026-12-20', hours: '2.5' })).toEqual({
      ok: true,
      payload: { workDate: '2026-12-20', hours: '2.5' },
    });
    expect(buildOvertimePreviewInput({ workDate: '2026-12-20', hours: '0' })).toEqual({
      ok: false,
      reason: 'invalid-hours',
    });

    // Annual 200h cap: 80% threshold = 160h
    expect(evaluateAnnualOvertimeCapStatus('159.99', 200)).toMatchObject({
      level: 'ok',
      nearAnnualCap: false,
      exceedsAnnualCap: false,
      annualCapHours: 200,
    });
    expect(evaluateAnnualOvertimeCapStatus('160', 200)).toMatchObject({
      level: 'near',
      nearAnnualCap: true,
      exceedsAnnualCap: false,
      percentLabel: '80',
      remainingBeforeCap: '40',
    });
    expect(evaluateAnnualOvertimeCapStatus('200.01', 200)).toMatchObject({
      level: 'exceeded',
      nearAnnualCap: true,
      exceedsAnnualCap: true,
      remainingBeforeCap: '0',
    });

    // Annual 300h cap: 80% threshold = 240h
    expect(evaluateAnnualOvertimeCapStatus('239.99', 300)).toMatchObject({
      level: 'ok',
      nearAnnualCap: false,
      exceedsAnnualCap: false,
      annualCapHours: 300,
    });
    expect(evaluateAnnualOvertimeCapStatus('240', 300)).toMatchObject({
      level: 'near',
      nearAnnualCap: true,
      exceedsAnnualCap: false,
      percentLabel: '80',
      remainingBeforeCap: '60',
    });
    expect(evaluateAnnualOvertimeCapStatus('300.01', 300)).toMatchObject({
      level: 'exceeded',
      nearAnnualCap: true,
      exceedsAnnualCap: true,
      remainingBeforeCap: '0',
    });
  });

  it('resets stale OT dayType and comp-off on workDate change and gates submit while preview syncs', () => {
    // Prior weekend/holiday draft could validly set comp-off; changing workDate immediately clears both.
    const priorWeekendResult = buildOvertimeSubmitInput({
      workDate: '2026-12-20',
      hours: '2',
      dayType: 'weekend',
      creditToCompOff: true,
    });
    expect(priorWeekendResult).toEqual({
      ok: true,
      payload: {
        workDate: '2026-12-20',
        hours: '2',
        dayType: 'weekend',
        isNight: false,
        creditToCompOff: true,
      },
    });

    const resetFromWeekend = resetOvertimeDateChangeState();
    expect(resetFromWeekend).toEqual({
      dayType: 'weekday',
      dayTypeManual: false,
      creditToCompOff: false,
    });

    // Switching from a holiday with comp-off enabled also resets to safe weekday defaults.
    const resetFromHoliday = resetOvertimeDateChangeState();
    expect(
      buildOvertimeSubmitInput({
        workDate: '2026-12-21',
        hours: '2',
        dayType: resetFromHoliday.dayType,
        creditToCompOff: resetFromHoliday.creditToCompOff,
      }),
    ).toEqual({
      ok: true,
      payload: {
        workDate: '2026-12-21',
        hours: '2',
        dayType: 'weekday',
        isNight: false,
        creditToCompOff: false,
      },
    });

    // Blocks submit while preview for the new workDate is pending or fetching.
    expect(
      isOvertimePreviewSyncPending({
        validWorkDate: true,
        workDate: '2026-12-21',
        dayTypeManual: false,
        previewWorkDate: undefined,
        isPending: true,
        isFetching: true,
      }),
    ).toBe(true);

    expect(
      isOvertimePreviewSyncPending({
        validWorkDate: true,
        workDate: ' 2026-12-21 ',
        dayTypeManual: false,
        previewWorkDate: '2026-12-20',
        isPending: false,
        isFetching: true,
      }),
    ).toBe(true);

    expect(
      isOvertimePreviewSyncPending({
        validWorkDate: true,
        workDate: '2026-12-21',
        dayTypeManual: false,
        previewWorkDate: null,
        isPending: true,
        isFetching: false,
      }),
    ).toBe(true);

    // Unblocks once preview resolves for workDate.trim().
    expect(
      isOvertimePreviewSyncPending({
        validWorkDate: true,
        workDate: ' 2026-12-21 ',
        dayTypeManual: false,
        previewWorkDate: '2026-12-21',
        isPending: false,
        isFetching: false,
      }),
    ).toBe(false);

    // Background refetch for the already-matching workDate does not block submit.
    expect(
      isOvertimePreviewSyncPending({
        validWorkDate: true,
        workDate: '2026-12-21',
        dayTypeManual: false,
        previewWorkDate: '2026-12-21',
        isPending: false,
        isFetching: true,
      }),
    ).toBe(false);

    // Unblocks when user explicitly picks a manual dayType override.
    expect(
      isOvertimePreviewSyncPending({
        validWorkDate: true,
        workDate: '2026-12-21',
        dayTypeManual: true,
        previewWorkDate: undefined,
        isPending: true,
        isFetching: true,
      }),
    ).toBe(false);

    // Unblocks on settled preview error (isPending: false && isFetching: false) with safe weekday defaults.
    expect(
      isOvertimePreviewSyncPending({
        validWorkDate: true,
        workDate: '2026-12-21',
        dayTypeManual: false,
        previewWorkDate: undefined,
        isPending: false,
        isFetching: false,
      }),
    ).toBe(false);

    // Invalid/partial workDate returns false here (handled by buildOvertimeSubmitInput).
    expect(
      isOvertimePreviewSyncPending({
        validWorkDate: false,
        workDate: '2026-12-',
        dayTypeManual: false,
        previewWorkDate: undefined,
        isPending: true,
        isFetching: true,
      }),
    ).toBe(false);
  });

  it('classifies Leave & OT server errors and resolves status/kind helpers', () => {
    expect(classifyLeaveOtError({ code: 'HR_LEAVE_REQUEST_MULTI_MONTH', status: 422 }).reason).toBe('multi-month');
    expect(classifyLeaveOtError({ code: 'HR_LEAVE_REQUEST_DAYS_EXCEED_SPAN', status: 422 }).reason).toBe(
      'days-exceed-span',
    );
    expect(classifyLeaveOtError({ code: 'HR_LEAVE_DAYS_OUT_OF_RANGE', status: 422 }).reason).toBe('invalid-days');
    expect(classifyLeaveOtError({ code: 'HR_LEAVE_BEFORE_HIRE', status: 422 }).reason).toBe('employment-period');
    expect(classifyLeaveOtError({ code: 'HR_COMP_OFF_INSUFFICIENT_BALANCE', status: 422 }).reason).toBe(
      'comp-off-insufficient',
    );
    expect(classifyLeaveOtError({ code: 'HR_COMP_OFF_WEEKEND_HOLIDAY_ONLY', status: 422 }).reason).toBe(
      'comp-off-day-type',
    );
    expect(classifyLeaveOtError({ code: 'HR_LEAVE_REQUEST_INVALID_STATE', status: 409 }).reason).toBe(
      'invalid-state',
    );
    expect(classifyLeaveOtError({ code: 'HR_OVERTIME_INVALID_STATE', status: 409 }).reason).toBe('invalid-state');
    expect(classifyLeaveOtError({ code: 'HR_OVERTIME_NOT_FOUND', status: 404 }).reason).toBe('not-found');
    expect(classifyLeaveOtError({ code: 'STEP_UP_REQUIRED', status: 403 }).reason).toBe('kernel-step-up');

    expect(leaveOtFailureMessageKey('employee-ended')).toBe('hr.requests.employeeEnded');
    expect(leaveOtFailureMessageKey('multi-month')).toBe('hr.requests.error.multiMonth');
    expect(leaveOtFailureMessageKey('comp-off-insufficient')).toBe('hr.requests.error.compOffInsufficient');
    expect(leaveOtFailureMessageKey('comp-off-day-type')).toBe('hr.requests.error.compOffDayType');

    expect(isBhxhLeaveKind('sickness_bhxh')).toBe(true);
    expect(isBhxhLeaveKind('maternity_bhxh')).toBe(true);
    expect(isBhxhLeaveKind('annual_leave')).toBe(false);

    expect(isCancellableRequestStatus('pending_l1')).toBe(true);
    expect(isCancellableRequestStatus('pending_final')).toBe(true);
    expect(isCancellableRequestStatus('approved')).toBe(false);
    expect(isCancellableRequestStatus('rejected')).toBe(false);
    expect(isCancellableRequestStatus('cancelled')).toBe(false);

    expect(HR_OVERTIME_MULTIPLIER_PERCENT).toEqual({ weekday: 150, weekend: 200, holiday: 300 });
    for (const kind of HR_LEAVE_REQUEST_KINDS) {
      expect(leaveKindMessageKey(kind)).toBe(`hr.requests.leave.kinds.${kind}`);
    }
    for (const dt of HR_OVERTIME_DAY_TYPES) {
      expect(overtimeDayTypeMessageKey(dt)).toBe(`hr.requests.ot.dayTypes.${dt}`);
    }
    expect(requestStatusMessageKey('pending_l1')).toBe('hr.requests.statuses.pending_l1');
    expect(requestStatusBadgeTone('approved')).toBe('success');
    expect(requestStatusBadgeTone('rejected')).toBe('danger');
    expect(requestStatusBadgeTone('pending_final')).toBe('warn');
    expect(requestStatusBadgeTone('cancelled')).toBe('info');
  });
});

describe('HR Leave & OT RPC actions and scope: mine enforcement', () => {
  it('strictly passes scope: mine on leave request list queries', async () => {
    expect(buildLeaveRequestsListInput()).toEqual({ scope: 'mine', limit: 100 });
    expect(buildLeaveRequestsListInput({ year: '2026', status: 'pending_l1', limit: 50 })).toEqual({
      scope: 'mine',
      year: '2026',
      status: 'pending_l1',
      limit: 50,
    });
    expect(buildLeaveBalanceInput('2026')).toEqual({ year: '2026' });
    expect(buildHolidayListInput('2026')).toEqual({ year: 2026 });
    expect(buildOvertimeListInput({ month: '2026-12' })).toEqual({ month: '2026-12', limit: 100 });

    const leaveRequestsMock = vi.fn(async () => [makeLeaveRequest()]);
    const client = {
      hr: {
        self: {
          leave: { requests: leaveRequestsMock },
        },
      },
    } as unknown as LudyClient;

    const res = await loadHrSelfLeaveRequests({ client }, { year: '2026' });
    expect(res.ok).toBe(true);
    expect(leaveRequestsMock).toHaveBeenCalledTimes(1);
    expect(leaveRequestsMock).toHaveBeenCalledWith({
      scope: 'mine',
      year: '2026',
      limit: 100,
    });
  });

  it('executes balances, holidays, leave submit/cancel, and OT preview/submit/cancel with offline & step-up guards', async () => {
    const leaveBalance = vi.fn(async () => makeLeaveBalance());
    const leaveSubmit = vi.fn(async (): Promise<HrSelfLeaveSubmitResult> => ({
      requestId: REQ_ID_1,
      status: 'pending_l1',
      overlapCount: 1,
      effectiveWorkdays: 2,
      excludedHolidayCount: 0,
      compensatoryWorkdayCount: 0,
    }));
    const leaveCancel = vi.fn(async (): Promise<HrLeaveRequestActionResult> => ({
      requestId: REQ_ID_1,
      status: 'cancelled',
      payrollLeaveEntryId: null,
    }));
    const compOffBalance = vi.fn(async () => makeCompOffBalance());
    const holidaysList = vi.fn(async () => makeHolidaysResult());
    const otList = vi.fn(async (): Promise<HrSelfOvertimeListResult> => ({
      requests: [makeOvertimeRequest()],
      teamPending: [],
      monthApprovedHours: '6',
      yearApprovedHours: '150',
      yearActiveHours: '165',
      annualCapHours: 200,
      nearAnnualCap: true,
      exceedsAnnualCap: false,
    }));
    const otPreview = vi.fn(async () => makeOvertimePreview());
    const otSubmit = vi.fn(async (): Promise<HrSelfOvertimeSubmitResult> => ({
      requestId: REQ_ID_2,
      status: 'pending_l1',
      month: '2026-12',
      monthHoursTotal: '14',
      exceedsMonthlyCap: false,
      dayHoursTotal: '4',
      exceedsDailyCap: false,
      year: '2026',
      yearHoursTotal: '162',
      annualCapHours: 200,
      nearAnnualCap: true,
      exceedsAnnualCap: false,
    }));
    const otCancel = vi.fn(async (): Promise<HrOvertimeActionResult> => ({
      requestId: REQ_ID_2,
      status: 'cancelled',
      payrollRunUpdated: false,
    }));

    const client = {
      hr: {
        self: {
          leave: {
            balance: leaveBalance,
            requests: vi.fn(async () => [makeLeaveRequest()]),
            submit: leaveSubmit,
            cancel: leaveCancel,
          },
          compOff: { balance: compOffBalance },
          holidays: { list: holidaysList },
          overtime: {
            list: otList,
            preview: otPreview,
            submit: otSubmit,
            cancel: otCancel,
          },
        },
      },
    } as unknown as LudyClient;

    expect(await loadHrSelfLeaveBalance({ client, isOffline: true }, { year: '2026' })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(leaveBalance).not.toHaveBeenCalled();

    const onKernelError = vi.fn();
    leaveBalance.mockRejectedValueOnce({ code: 'STEP_UP_REQUIRED', status: 403 });
    const stepUpRes = await loadHrSelfLeaveBalance({ client, onKernelError }, { year: '2026' });
    expect(stepUpRes).toMatchObject({ ok: false, reason: 'kernel-step-up' });
    expect(onKernelError).toHaveBeenCalledTimes(1);

    expect((await loadHrSelfLeaveBalance({ client }, { year: '2026' })).ok).toBe(true);
    expect((await loadHrSelfCompOffBalance({ client }, { limit: 20 })).ok).toBe(true);
    expect(compOffBalance).toHaveBeenCalledWith({ limit: 20 });
    expect((await loadHrSelfHolidays({ client }, { year: 2026 })).ok).toBe(true);
    expect(holidaysList).toHaveBeenCalledWith({ year: 2026 });

    // Client-side validation prevents RPC call on invalid draft
    const invalidLeave = await submitHrSelfLeaveRequest(
      { client },
      { startOn: '2026-12-30', endOn: '2027-01-01', kind: 'annual_leave', days: '1' },
    );
    expect(invalidLeave).toEqual({ ok: false, reason: 'multi-month' });
    expect(leaveSubmit).not.toHaveBeenCalled();

    const okLeave = await submitHrSelfLeaveRequest(
      { client },
      { startOn: '2026-12-21', endOn: '2026-12-22', kind: 'annual_leave', days: '2', reason: 'Year-end rest' },
    );
    expect(okLeave.ok).toBe(true);
    expect(leaveSubmit).toHaveBeenCalledWith({
      startOn: '2026-12-21',
      endOn: '2026-12-22',
      kind: 'annual_leave',
      days: '2',
      reason: 'Year-end rest',
    });

    expect((await cancelHrSelfLeaveRequest({ client }, REQ_ID_1)).ok).toBe(true);
    expect(leaveCancel).toHaveBeenCalledWith({ requestId: REQ_ID_1 });

    expect((await loadHrSelfOvertimeList({ client }, { month: '2026-12' })).ok).toBe(true);
    expect(otList).toHaveBeenCalledWith({ month: '2026-12', limit: 100 });

    expect((await loadHrSelfOvertimePreview({ client }, { workDate: '2026-12-20', hours: '4' })).ok).toBe(true);
    expect(otPreview).toHaveBeenCalledWith({ workDate: '2026-12-20', hours: '4' });

    const invalidOt = await submitHrSelfOvertime(
      { client },
      { workDate: '2026-12-17', hours: '2', dayType: 'weekday', creditToCompOff: true },
    );
    expect(invalidOt).toEqual({ ok: false, reason: 'comp-off-day-type' });
    expect(otSubmit).not.toHaveBeenCalled();

    const okOt = await submitHrSelfOvertime(
      { client },
      {
        workDate: '2026-12-20',
        hours: '4',
        dayType: 'weekend',
        isNight: false,
        creditToCompOff: true,
        reason: 'Deploy migration',
      },
    );
    expect(okOt.ok).toBe(true);
    expect(otSubmit).toHaveBeenCalledWith({
      workDate: '2026-12-20',
      hours: '4',
      dayType: 'weekend',
      isNight: false,
      creditToCompOff: true,
      reason: 'Deploy migration',
    });

    expect((await cancelHrSelfOvertime({ client }, REQ_ID_2)).ok).toBe(true);
    expect(otCancel).toHaveBeenCalledWith({ requestId: REQ_ID_2 });
  });
});

describe('Org-scope safety, UI wiring, i18n parity, and @ludy/kernel-contract sync', () => {
  it('matches all hr.requests query keys with QueryClient prefix invalidation and org-scoped removal', async () => {
    const qc = new QueryClient();
    const server = 'https://ludy.example.com';
    const orgA = 'acme-a';
    const orgB = 'acme-b';
    const uid = EMP_ID;
    expect(hrRequestsScopeKey(server, orgA)).toEqual(['hr', 'requests', server, orgA]);

    const orgAKeys = [
      hrRequestsQueryKey(server, orgA, uid, 'leave-balance', '2026'),
      hrRequestsQueryKey(server, orgA, uid, 'comp-off'),
      hrRequestsQueryKey(server, orgA, uid, 'holidays', 2026),
      hrRequestsQueryKey(server, orgA, uid, 'leave-list', '2026'),
      hrRequestsQueryKey(server, orgA, uid, 'ot-list', '2026-12'),
      hrRequestsQueryKey(server, orgA, uid, 'ot-preview', '2026-12-20', '2'),
    ];
    const orgBKey = hrRequestsQueryKey(server, orgB, uid, 'leave-balance', '2026');

    for (const key of orgAKeys) {
      qc.setQueryData(key, { ok: true });
    }
    qc.setQueryData(orgBKey, { ok: true });

    await qc.invalidateQueries({ queryKey: hrRequestsScopeKey(server, orgA) });
    for (const key of orgAKeys) {
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
    }
    expect(qc.getQueryState(orgBKey)?.isInvalidated).toBe(false);

    qc.removeQueries({ queryKey: hrRequestsScopeKey(server, orgA) });
    for (const key of orgAKeys) {
      expect(qc.getQueryData(key)).toBeUndefined();
    }
    expect(qc.getQueryData(orgBKey)).toEqual({ ok: true });

    qc.removeQueries({ queryKey: ['hr'] });
    expect(qc.getQueryData(orgBKey)).toBeUndefined();
    qc.clear();
  });

  it('wires requests sub-tab, purges hr.requests queries on revocation, and obeys copy hygiene', () => {
    const workspaceSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrWorkspaceScreen.tsx'),
      'utf8',
    );
    expect(workspaceSrc).toContain("id: 'requests'");
    expect(workspaceSrc).toContain('HrLeaveOtView');
    expect(workspaceSrc).toContain("['hr', 'requests', serverUrl, orgSlug]");

    const viewSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrLeaveOtView.tsx'),
      'utf8',
    );
    expect(viewSrc).toContain('hrRequestsQueryKey');
    expect(viewSrc).toContain('hrRequestsScopeKey');
    expect(viewSrc).toContain('isTenantScopeCurrent');
    expect(viewSrc).toContain('isScopeActive');
    expect(viewSrc).toContain('resetOvertimeDateChangeState');
    expect(viewSrc).toContain('isOvertimePreviewSyncPending');
    expect(viewSrc).toContain('otPreviewSyncPending');
    expect(viewSrc).not.toContain('teamPending');

    const modelSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'leave-ot-model.ts'),
      'utf8',
    );
    expect(modelSrc).not.toMatch(/\bparseFloat\b/);

    for (const rel of [
      'src/screens/hr/leave-ot-model.ts',
      'src/screens/hr/leave-ot-actions.ts',
      'src/screens/hr/HrLeaveOtView.tsx',
      'src/screens/hr/i18n-leave-ot.ts',
    ]) {
      const content = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      const codeOnly = content
        .split('\n')
        .filter((line) => !line.trim().startsWith('//'))
        .join('\n');
      expect(content.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), rel).toBe(true);
      expect(content, rel).not.toMatch(/[\u2014\u2013]/);
      expect(codeOnly, rel).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly/i);
    }

    expect(Object.keys(HR_LEAVE_OT_MESSAGES.vi).sort()).toEqual(
      Object.keys(HR_LEAVE_OT_MESSAGES.en).sort(),
    );
    for (const key of Object.keys(HR_LEAVE_OT_MESSAGES.vi) as Array<keyof typeof HR_LEAVE_OT_MESSAGES.vi>) {
      const viMsg = HR_LEAVE_OT_MESSAGES.vi[key];
      const enMsg = HR_LEAVE_OT_MESSAGES.en[key];
      expect(viMsg, `vi.${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(enMsg, `en.${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(viMsg, `vi.${key}`).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly/i);
      expect(enMsg, `en.${key}`).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly/i);
      expect(viMsg.match(/\{\w+\}/g)?.sort() ?? [], key).toEqual(
        enMsg.match(/\{\w+\}/g)?.sort() ?? [],
      );
    }
  });

  it('validates built RPC inputs directly against @ludy/kernel-contract Zod schemas', async () => {
    const contract = await loadHrContract();

    const leaveAnnual = buildLeaveSubmitInput({
      startOn: '2026-12-21',
      endOn: '2026-12-22',
      kind: 'annual_leave',
      days: '1.5',
      reason: 'Year-end break',
    });
    expect(leaveAnnual.ok).toBe(true);
    if (leaveAnnual.ok) {
      expect(contract.zHrSelfLeaveRequestSubmit.safeParse(leaveAnnual.payload).success).toBe(true);
    }

    const leaveUnpaid = buildLeaveSubmitInput({
      startOn: '2026-12-21',
      endOn: '2026-12-21',
      kind: 'unpaid_leave',
      days: '0.5',
    });
    expect(leaveUnpaid.ok).toBe(true);
    if (leaveUnpaid.ok) {
      expect(contract.zHrSelfLeaveRequestSubmit.safeParse(leaveUnpaid.payload).success).toBe(true);
    }

    const leaveBhxh = buildLeaveSubmitInput({
      startOn: '2026-12-17',
      endOn: '2026-12-19',
      kind: 'sickness_bhxh',
      days: '3',
      hospitalDischargeOn: '2026-12-19',
      bhxhCertificateNo: 'CN-2026-001',
    });
    expect(leaveBhxh.ok).toBe(true);
    if (leaveBhxh.ok) {
      expect(contract.zHrSelfLeaveRequestSubmit.safeParse(leaveBhxh.payload).success).toBe(true);
    }

    // Verify contract itself rejects multi-month, 2-decimal unpaid_leave, and BHXH on non-BHXH
    expect(
      contract.zHrSelfLeaveRequestSubmit.safeParse({
        startOn: '2026-12-31',
        endOn: '2027-01-01',
        kind: 'annual_leave',
        days: '1',
      }).success,
    ).toBe(false);
    expect(
      contract.zHrSelfLeaveRequestSubmit.safeParse({
        startOn: '2026-12-17',
        endOn: '2026-12-18',
        kind: 'unpaid_leave',
        days: '1.25',
      }).success,
    ).toBe(false);
    expect(
      contract.zHrSelfLeaveRequestSubmit.safeParse({
        startOn: '2026-12-17',
        endOn: '2026-12-17',
        kind: 'annual_leave',
        days: '1',
        hospitalDischargeOn: '2026-12-17',
      }).success,
    ).toBe(false);

    const otWeekday = buildOvertimeSubmitInput({
      workDate: '2026-12-17',
      hours: '2.5',
      dayType: 'weekday',
      isNight: true,
      creditToCompOff: false,
      reason: 'Release verification',
    });
    expect(otWeekday.ok).toBe(true);
    if (otWeekday.ok) {
      expect(contract.zHrSelfOvertimeSubmit.safeParse(otWeekday.payload).success).toBe(true);
    }

    const otHolidayCompOff = buildOvertimeSubmitInput({
      workDate: '2026-12-31',
      hours: '4',
      dayType: 'holiday',
      isNight: false,
      creditToCompOff: true,
    });
    expect(otHolidayCompOff.ok).toBe(true);
    if (otHolidayCompOff.ok) {
      expect(contract.zHrSelfOvertimeSubmit.safeParse(otHolidayCompOff.payload).success).toBe(true);
    }

    expect(
      contract.zHrSelfOvertimeSubmit.safeParse({
        workDate: '2026-12-17',
        hours: '2',
        dayType: 'weekday',
        creditToCompOff: true,
      }).success,
    ).toBe(false);

    const previewDefault = buildOvertimePreviewInput({ workDate: '2026-12-20' });
    expect(previewDefault.ok).toBe(true);
    if (previewDefault.ok) {
      expect(contract.zHrSelfOvertimePreview.safeParse(previewDefault.payload).success).toBe(true);
    }

    const previewWithHours = buildOvertimePreviewInput({ workDate: '2026-12-20', hours: '3.25' });
    expect(previewWithHours.ok).toBe(true);
    if (previewWithHours.ok) {
      expect(contract.zHrSelfOvertimePreview.safeParse(previewWithHours.payload).success).toBe(true);
    }
  });
});
