// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic unit, RPC action, deep-link capability/biometric-invariant, hygiene, and
// @ludy/kernel-contract Zod sync tests for mobile HRM S35-1 (issue #9617).

import type { LudyClient } from '@ludy/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  cancelHrAttendanceCorrection,
  confirmHrSelfTimesheet,
  disputeHrSelfTimesheet,
  loadHrAttendanceCorrections,
  loadHrSelfTimesheetGet,
  loadHrSelfTimesheetList,
  submitHrAttendanceCorrection,
} from '../src/screens/hr/attendance-ext-actions.ts';
import {
  attendanceExtFailureMessageKey,
  buildAttendanceCorrectionListInput,
  buildAttendanceCorrectionSubmitInput,
  buildSelfTimesheetConfirmInput,
  buildSelfTimesheetDisputeInput,
  buildSelfTimesheetGetInput,
  buildSelfTimesheetListInput,
  canConfirmTimesheetItem,
  canDisputeTimesheetItem,
  classifyAttendanceExtError,
  filterLinkableCorrections,
  formatDecimalDays,
  formatDecimalHours,
  hrAttendanceCorrectionsQueryKey,
  hrAttendanceCorrectionsScopeKey,
  hrTimesheetDetailQueryKey,
  hrTimesheetListQueryKey,
  hrTimesheetScopeKey,
  isCancellableCorrectionStatus,
  isOvernightCorrectionCheckOut,
  isValidCalendarDate,
  nextCalendarDate,
  resolveHrDeepLinkTarget,
  totalTimesheetOtHours,
  vietnamDateOfIso,
  type HrAttendanceCorrectionView,
  type HrSelfTimesheetItem,
} from '../src/screens/hr/attendance-ext-model.ts';
import { HR_ATTENDANCE_EXT_MESSAGES } from '../src/screens/hr/i18n-attendance-ext.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface HrAttendanceExtContractExports {
  zHrSelfAttendanceCorrectionSubmit: ContractSchema;
  zHrSelfAttendanceCorrectionList: ContractSchema;
  zHrAttendanceCorrectionRef: ContractSchema;
  zHrSelfTimesheetList: ContractSchema;
  zHrSelfTimesheetGet: ContractSchema;
  zHrSelfTimesheetConfirm: ContractSchema;
  zHrSelfTimesheetDispute: ContractSchema;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const EMP_ID = '00000000-0000-4000-8000-000000000111';
const ENTITY_ID = '00000000-0000-4000-8000-000000000222';
const DEPT_ID = '00000000-0000-4000-8000-000000000333';
const CORR_ID = '00000000-0000-4000-8000-000000000444';
const PERIOD_ID = '00000000-0000-4000-8000-000000000555';
const CONF_ID = '00000000-0000-4000-8000-000000000666';
const RUN_ID = '00000000-0000-4000-8000-000000000777';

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

async function loadContract(): Promise<HrAttendanceExtContractExports> {
  const url = resolvePackageEntry('packages/kernel-contract');
  return (await import(/* @vite-ignore */ url)) as HrAttendanceExtContractExports;
}

function makeCorrection(overrides: Partial<HrAttendanceCorrectionView> = {}): HrAttendanceCorrectionView {
  return {
    id: CORR_ID,
    legalEntityId: ENTITY_ID,
    employeeId: EMP_ID,
    employeeName: 'Nguyen Van An',
    departmentId: DEPT_ID,
    departmentName: 'Engineering',
    attendanceLogId: null,
    kind: 'missed_checkout',
    attendanceDate: '2026-12-16',
    requestedCheckIn: '2026-12-16T08:00:00+07:00',
    requestedCheckOut: '2026-12-16T17:30:00+07:00',
    reason: 'Forgot to check out after client meeting',
    status: 'pending_l1',
    l1ApproverUserId: null,
    l1ActedAt: null,
    finalActedBy: null,
    finalActedAt: null,
    decisionNote: null,
    matchesApprovedShift: true,
    matchesApprovedTrip: false,
    cleanMatch: true,
    createdAt: '2026-12-17T01:00:00.000Z',
    updatedAt: '2026-12-17T01:00:00.000Z',
    ...overrides,
  };
}

function makeTimesheetItem(overrides?: {
  period?: Partial<HrSelfTimesheetItem['period']>;
  confirmation?: Partial<HrSelfTimesheetItem['confirmation']>;
}): HrSelfTimesheetItem {
  return {
    period: {
      id: PERIOD_ID,
      legalEntityId: ENTITY_ID,
      month: '2026-12',
      status: 'published',
      deadlineAt: '2027-01-03T10:00:00.000Z',
      publishedAt: '2026-12-31T08:00:00.000Z',
      publishedBy: EMP_ID,
      lockedAt: null,
      lockedBy: null,
      lockNote: null,
      reopenedAt: null,
      reopenedBy: null,
      reopenReason: null,
      createdAt: '2026-12-31T08:00:00.000Z',
      updatedAt: '2026-12-31T08:00:00.000Z',
      ...overrides?.period,
    },
    confirmation: {
      id: CONF_ID,
      legalEntityId: ENTITY_ID,
      periodId: PERIOD_ID,
      employeeId: EMP_ID,
      employeeName: 'Nguyen Van An',
      departmentId: DEPT_ID,
      departmentName: 'Engineering',
      standardDays: '22.0',
      workedDays: '21.5',
      workedHours: '172.00',
      paidLeaveDays: '0.5',
      unpaidDays: '0',
      otWeekdayHours: '1.1',
      otWeekendHours: '2.2',
      otHolidayHours: '0.3',
      nightHours: '4.5',
      lateCount: 1,
      earlyLeaveCount: 0,
      missingCheckoutCount: 0,
      status: 'pending',
      confirmedAt: null,
      confirmedBy: null,
      disputedAt: null,
      disputeReason: null,
      correctionId: null,
      resolvedAt: null,
      resolvedBy: null,
      resolutionNote: null,
      snapshotAt: '2026-12-31T08:00:00.000Z',
      updatedAt: '2026-12-31T08:00:00.000Z',
      ...overrides?.confirmation,
    },
  };
}

describe('Attendance corrections validation & VN (+07:00) overnight rules', () => {
  it('validates calendar dates, next-day rollover, and VN (+07:00) date extraction', () => {
    expect(isValidCalendarDate('2026-12-17')).toBe(true);
    expect(isValidCalendarDate('2024-02-29')).toBe(true);
    expect(isValidCalendarDate('2026-02-29')).toBe(false);
    expect(isValidCalendarDate('2026-13-01')).toBe(false);
    expect(nextCalendarDate('2026-12-31')).toBe('2027-01-01');
    expect(vietnamDateOfIso('2026-12-16T18:30:00.000Z')).toBe('2026-12-17');
    expect(vietnamDateOfIso('2026-12-17T08:00:00+07:00')).toBe('2026-12-17');
    expect(vietnamDateOfIso('2026-02-30T08:00:00+07:00')).toBeNull();
    expect(isOvernightCorrectionCheckOut('2026-12-16', '2026-12-17T06:00:00+07:00')).toBe(true);
    expect(isOvernightCorrectionCheckOut('2026-12-16', '2026-12-16T17:30:00+07:00')).toBe(false);
  });

  it('builds valid same-day, single-punch, and overnight <=24h correction payloads', () => {
    const sameDay = buildAttendanceCorrectionSubmitInput({
      attendanceDate: '2026-12-17',
      kind: 'time_adjustment',
      requestedCheckIn: '8:30',
      requestedCheckOut: '17:45',
      reason: '  Adjusted punch times  ',
    });
    expect(sameDay).toEqual({
      ok: true,
      payload: {
        attendanceDate: '2026-12-17',
        kind: 'time_adjustment',
        requestedCheckIn: '2026-12-17T08:30:00+07:00',
        requestedCheckOut: '2026-12-17T17:45:00+07:00',
        reason: 'Adjusted punch times',
      },
    });

    const checkOutOnly = buildAttendanceCorrectionSubmitInput({
      attendanceDate: '2026-12-17',
      kind: 'missed_checkout',
      requestedCheckOut: '18:00',
      reason: 'Missed checkout on client visit',
    });
    expect(checkOutOnly).toEqual({
      ok: true,
      payload: {
        attendanceDate: '2026-12-17',
        kind: 'missed_checkout',
        requestedCheckOut: '2026-12-17T18:00:00+07:00',
        reason: 'Missed checkout on client visit',
      },
    });

    const overnight24h = buildAttendanceCorrectionSubmitInput({
      attendanceDate: '2026-12-17',
      kind: 'client_visit',
      requestedCheckIn: '22:00',
      requestedCheckOut: '06:00',
      checkOutNextDay: true,
      reason: 'Overnight deployment shift',
    });
    expect(overnight24h).toEqual({
      ok: true,
      payload: {
        attendanceDate: '2026-12-17',
        kind: 'client_visit',
        requestedCheckIn: '2026-12-17T22:00:00+07:00',
        requestedCheckOut: '2026-12-18T06:00:00+07:00',
        reason: 'Overnight deployment shift',
      },
    });

    const exact24h = buildAttendanceCorrectionSubmitInput({
      attendanceDate: '2026-12-17',
      kind: 'time_adjustment',
      requestedCheckIn: '08:00',
      requestedCheckOut: '08:00',
      checkOutNextDay: true,
      reason: 'Exact 24h boundary',
    });
    expect(exact24h.ok).toBe(true);
  });

  it('rejects invalid dates, missing times, out < in, >24h spans, VN date mismatches, and invalid reasons', () => {
    expect(
      buildAttendanceCorrectionSubmitInput({
        attendanceDate: '2026-02-30',
        kind: 'missed_checkin',
        requestedCheckIn: '08:00',
        reason: 'Bad date',
      }),
    ).toEqual({ ok: false, reason: 'invalid-date' });

    expect(
      buildAttendanceCorrectionSubmitInput({
        attendanceDate: '2026-12-17',
        kind: 'missed_checkin',
        reason: 'No times given',
      }),
    ).toEqual({ ok: false, reason: 'missing-time' });

    expect(
      buildAttendanceCorrectionSubmitInput({
        attendanceDate: '2026-12-17',
        kind: 'missed_checkin',
        requestedCheckIn: '25:00',
        reason: 'Invalid hour',
      }),
    ).toEqual({ ok: false, reason: 'invalid-time-format' });

    expect(
      buildAttendanceCorrectionSubmitInput({
        attendanceDate: '2026-12-17',
        kind: 'time_adjustment',
        requestedCheckIn: '17:00',
        requestedCheckOut: '08:00',
        reason: 'Out before in',
      }),
    ).toEqual({ ok: false, reason: 'checkout-before-checkin' });

    expect(
      buildAttendanceCorrectionSubmitInput({
        attendanceDate: '2026-12-17',
        kind: 'time_adjustment',
        requestedCheckIn: '08:00',
        requestedCheckOut: '08:01',
        checkOutNextDay: true,
        reason: 'Over 24h span',
      }),
    ).toEqual({ ok: false, reason: 'exceeds-24h' });

    expect(
      buildAttendanceCorrectionSubmitInput({
        attendanceDate: '2026-12-17',
        kind: 'missed_checkin',
        requestedCheckIn: '2026-12-16T23:30:00+07:00',
        reason: 'Wrong VN date for check-in',
      }),
    ).toEqual({ ok: false, reason: 'date-mismatch' });

    expect(
      buildAttendanceCorrectionSubmitInput({
        attendanceDate: '2026-12-17',
        kind: 'missed_checkout',
        requestedCheckOut: '2026-12-19T01:00:00+07:00',
        reason: 'Check-out 2 days later',
      }),
    ).toEqual({ ok: false, reason: 'date-mismatch' });

    expect(
      buildAttendanceCorrectionSubmitInput({
        attendanceDate: '2026-12-17',
        kind: 'missed_checkin',
        requestedCheckIn: '08:00',
        reason: '   ',
      }),
    ).toEqual({ ok: false, reason: 'reason-invalid' });

    expect(
      buildAttendanceCorrectionSubmitInput({
        attendanceDate: '2026-12-17',
        kind: 'missed_checkin',
        requestedCheckIn: '08:00',
        reason: 'a'.repeat(1001),
      }),
    ).toEqual({ ok: false, reason: 'reason-invalid' });

    expect(
      buildAttendanceCorrectionSubmitInput({
        attendanceDate: '2026-12-17',
        kind: 'missed_checkin',
        requestedCheckIn: '08:00',
        reason: 'bad\u0000reason',
      }),
    ).toEqual({ ok: false, reason: 'reason-invalid' });
  });

  it('always passes scope: mine on correction list and checks cancellable statuses', () => {
    expect(buildAttendanceCorrectionListInput({ month: '2026-12' })).toEqual({
      scope: 'mine',
      month: '2026-12',
    });
    expect(buildAttendanceCorrectionListInput({ month: 'bad', limit: 999 })).toEqual({
      scope: 'mine',
      limit: 200,
    });
    expect(isCancellableCorrectionStatus('pending')).toBe(true);
    expect(isCancellableCorrectionStatus('pending_l1')).toBe(true);
    expect(isCancellableCorrectionStatus('pending_final')).toBe(true);
    expect(isCancellableCorrectionStatus('approved')).toBe(false);
    expect(isCancellableCorrectionStatus('rejected')).toBe(false);
    expect(isCancellableCorrectionStatus('cancelled')).toBe(false);

    const linkable = filterLinkableCorrections([
      makeCorrection({ status: 'pending_l1' }),
      makeCorrection({ status: 'approved' }),
      makeCorrection({ status: 'rejected' }),
      makeCorrection({ status: 'cancelled' }),
    ]);
    expect(linkable.map((r) => r.status)).toEqual(['pending_l1', 'approved']);
  });
});

describe('Monthly timesheet decimal-string formatting, optimistic confirm, and error classification', () => {
  it('formats decimal strings and sums OT hours via BigInt without JS float drift', () => {
    const item = makeTimesheetItem({
      confirmation: {
        otWeekdayHours: '0.1',
        otWeekendHours: '0.2',
        otHolidayHours: '0.0',
      },
    });
    expect(totalTimesheetOtHours(item.confirmation)).toBe('0.3');
    expect(formatDecimalDays('21.50', 'vi')).toBe('21,5');
    expect(formatDecimalDays('21.50', 'en')).toBe('21.5');
    expect(formatDecimalHours('172.25', 'vi')).toBe('172,25');
    expect(formatDecimalHours('172.25', 'en')).toBe('172.25');
  });

  it('evaluates confirm/dispute permissions strictly against period and confirmation statuses', () => {
    const publishedPending = makeTimesheetItem();
    expect(canConfirmTimesheetItem(publishedPending, 'active')).toBe(true);
    expect(canDisputeTimesheetItem(publishedPending, 'active')).toBe(true);
    expect(canConfirmTimesheetItem(publishedPending, 'ended')).toBe(false);
    expect(canDisputeTimesheetItem(publishedPending, 'ended')).toBe(false);

    const lockedPending = makeTimesheetItem({ period: { status: 'locked' } });
    expect(canConfirmTimesheetItem(lockedPending, 'active')).toBe(false);
    expect(canDisputeTimesheetItem(lockedPending, 'active')).toBe(false);

    const disputed = makeTimesheetItem({ confirmation: { status: 'disputed' } });
    expect(canConfirmTimesheetItem(disputed, 'active')).toBe(false);
    expect(canDisputeTimesheetItem(disputed, 'active')).toBe(false);

    const confirmed = makeTimesheetItem({ confirmation: { status: 'confirmed' } });
    expect(canConfirmTimesheetItem(confirmed, 'active')).toBe(false);
    expect(canDisputeTimesheetItem(confirmed, 'active')).toBe(false);
  });

  it('classifies all attendance-correction and timesheet domain errors cleanly', () => {
    const cases: Array<[unknown, string]> = [
      [{ code: 'HR_SELF_NOT_LINKED', status: 403 }, 'not-linked'],
      [{ code: 'HR_EMPLOYEE_ENDED', status: 409 }, 'employee-ended'],
      [{ code: 'HR_TIMESHEET_EMPLOYEE_INACTIVE', status: 409 }, 'employee-ended'],
      [{ code: 'HR_EMPLOYEE_ERASED', status: 409 }, 'employee-erased'],
      [{ code: 'HR_ATTENDANCE_TIME_INVALID', status: 400 }, 'time-invalid'],
      [{ code: 'HR_ATTENDANCE_CORRECTION_INVALID_STATE', status: 409 }, 'correction-invalid-state'],
      [{ code: 'HR_ATTENDANCE_CORRECTION_DUPLICATE', status: 409 }, 'correction-duplicate'],
      [{ code: 'HR_TIMESHEET_PERIOD_NOT_FOUND', status: 404 }, 'not-found'],
      [{ code: 'HR_TIMESHEET_SNAPSHOT_STALE', status: 409 }, 'timesheet-snapshot-stale'],
      [{ code: 'HR_TIMESHEET_PERIOD_NOT_PUBLISHED', status: 409 }, 'timesheet-period-not-published'],
      [{ code: 'HR_TIMESHEET_ALREADY_CONFIRMED', status: 409 }, 'timesheet-already-confirmed'],
      [{ code: 'HR_TIMESHEET_ALREADY_DISPUTED', status: 409 }, 'timesheet-already-disputed'],
      [{ code: 'HR_TIMESHEET_DISPUTE_PENDING_RESOLUTION', status: 409 }, 'timesheet-dispute-pending'],
      [{ code: 'HR_TIMESHEET_CORRECTION_NOT_FOUND', status: 404 }, 'timesheet-correction-not-found'],
      [{ code: 'STEP_UP_REQUIRED', status: 403 }, 'kernel-step-up'],
    ];

    for (const [error, expectedReason] of cases) {
      const classified = classifyAttendanceExtError(error);
      expect(classified.reason).toBe(expectedReason);
      const key = attendanceExtFailureMessageKey(classified.reason);
      expect(typeof key).toBe('string');
      expect(key.length).toBeGreaterThan(0);
    }
  });

  it('builds tenant-scoped query keys beginning with [hr, attendance-corrections, ...] and [hr, timesheet, ...]', () => {
    expect(hrAttendanceCorrectionsScopeKey('https://ludy.vn', 'acme')).toEqual([
      'hr',
      'attendance-corrections',
      'https://ludy.vn',
      'acme',
    ]);
    expect(hrAttendanceCorrectionsQueryKey('https://ludy.vn', 'acme', EMP_ID, '2026-12')).toEqual([
      'hr',
      'attendance-corrections',
      'https://ludy.vn',
      'acme',
      EMP_ID,
      '2026-12',
    ]);
    expect(hrTimesheetScopeKey('https://ludy.vn', 'acme')).toEqual([
      'hr',
      'timesheet',
      'https://ludy.vn',
      'acme',
    ]);
    expect(hrTimesheetListQueryKey('https://ludy.vn', 'acme', EMP_ID)).toEqual([
      'hr',
      'timesheet',
      'https://ludy.vn',
      'acme',
      EMP_ID,
      'list',
      '',
    ]);
    expect(hrTimesheetDetailQueryKey('https://ludy.vn', 'acme', EMP_ID, PERIOD_ID)).toEqual([
      'hr',
      'timesheet',
      'https://ludy.vn',
      'acme',
      EMP_ID,
      'detail',
      PERIOD_ID,
    ]);
  });
});

describe('HR deep-link target resolution and biometric lock invariant', () => {
  it('enforces active orgSlug match, manager fallback, and preserves payslip biometric lock', () => {
    expect(
      resolveHrDeepLinkTarget({
        route: { kind: 'hr', orgSlug: 'other-org', tab: 'attendance', attendanceSection: 'corrections' },
        activeOrgSlug: 'acme',
        canOpenAttendance: true,
        canOpenTeam: true,
      }),
    ).toBeNull();

    expect(
      resolveHrDeepLinkTarget({
        route: { kind: 'hr', orgSlug: 'acme', tab: 'team' },
        activeOrgSlug: 'acme',
        canOpenAttendance: true,
        canOpenTeam: false,
      }),
    ).toEqual({
      tab: 'attendance',
      attendanceSection: 'checkin',
      timesheetPeriodId: null,
    });

    expect(
      resolveHrDeepLinkTarget({
        route: { kind: 'hr', orgSlug: 'acme', tab: 'team' },
        activeOrgSlug: 'acme',
        canOpenAttendance: true,
        canOpenTeam: true,
      }),
    ).toEqual({
      tab: 'team',
      attendanceSection: null,
      timesheetPeriodId: null,
    });

    expect(
      resolveHrDeepLinkTarget({
        route: {
          kind: 'hr',
          orgSlug: 'acme',
          tab: 'attendance',
          attendanceSection: 'timesheet',
          timesheetPeriodId: PERIOD_ID,
        },
        activeOrgSlug: 'acme',
        canOpenAttendance: true,
        canOpenTeam: false,
      }),
    ).toEqual({
      tab: 'attendance',
      attendanceSection: 'timesheet',
      timesheetPeriodId: PERIOD_ID,
    });

    expect(
      resolveHrDeepLinkTarget({
        route: { kind: 'hr', orgSlug: 'acme', tab: 'payslips', runId: RUN_ID },
        activeOrgSlug: 'acme',
        canOpenAttendance: true,
        canOpenTeam: false,
      }),
    ).toEqual({
      tab: 'payslips',
      attendanceSection: null,
      timesheetPeriodId: null,
    });

    const workspaceSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrWorkspaceScreen.tsx'),
      'utf8',
    );
    expect(workspaceSrc).toContain('hrAttendanceCorrectionsScopeKey');
    expect(workspaceSrc).toContain('hrTimesheetScopeKey');
    expect(workspaceSrc).not.toContain('payslips.list');
    expect(workspaceSrc).not.toContain('payslips.get');

    const payslipsSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrPayslipsView.tsx'),
      'utf8',
    );
    expect(payslipsSrc).toContain('createPayslipGate');
  });
});

describe('Attendance corrections and monthly timesheet RPC actions', () => {
  it('invokes corrections.{list,submit,cancel} with scope: mine and handles offline/step-up errors', async () => {
    const list = vi.fn(async () => ({ requests: [makeCorrection()], teamPending: [] }));
    const submit = vi.fn(async () => ({ requestId: CORR_ID, status: 'pending_l1' as const, attendanceLogId: null }));
    const cancel = vi.fn(async () => ({ requestId: CORR_ID, status: 'cancelled' as const, attendanceLogId: null }));

    const client = {
      hr: {
        self: {
          attendance: {
            corrections: { list, submit, cancel },
          },
        },
      },
    } as unknown as LudyClient;

    expect(await loadHrAttendanceCorrections({ client, isOffline: true })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(list).not.toHaveBeenCalled();

    const listRes = await loadHrAttendanceCorrections({ client }, { month: '2026-12' });
    expect(listRes.ok).toBe(true);
    expect(list).toHaveBeenCalledWith({ scope: 'mine', month: '2026-12' });

    const submitRes = await submitHrAttendanceCorrection(
      { client },
      {
        attendanceDate: '2026-12-16',
        kind: 'missed_checkout',
        requestedCheckIn: '08:00',
        requestedCheckOut: '17:30',
        reason: 'Forgot to check out',
      },
    );
    expect(submitRes.ok).toBe(true);
    expect(submit).toHaveBeenCalledWith({
      attendanceDate: '2026-12-16',
      kind: 'missed_checkout',
      requestedCheckIn: '2026-12-16T08:00:00+07:00',
      requestedCheckOut: '2026-12-16T17:30:00+07:00',
      reason: 'Forgot to check out',
    });

    const cancelRes = await cancelHrAttendanceCorrection({ client }, CORR_ID.toUpperCase());
    expect(cancelRes.ok).toBe(true);
    expect(cancel).toHaveBeenCalledWith({ requestId: CORR_ID });

    const onKernelError = vi.fn();
    cancel.mockRejectedValueOnce({ code: 'STEP_UP_REQUIRED', status: 403 });
    const stepUpRes = await cancelHrAttendanceCorrection({ client, onKernelError }, CORR_ID);
    expect(stepUpRes).toMatchObject({ ok: false, reason: 'kernel-step-up' });
    expect(onKernelError).toHaveBeenCalledTimes(1);
  });

  it('invokes timesheet.{list,get,confirm,dispute}, passes expectedSnapshotAt, and surfaces HR_TIMESHEET_SNAPSHOT_STALE', async () => {
    const item = makeTimesheetItem();
    const list = vi.fn(async () => ({ employeeId: EMP_ID, items: [item] }));
    const get = vi.fn(async () => item);
    const confirm = vi.fn(async () => makeTimesheetItem({ confirmation: { status: 'confirmed' } }));
    const dispute = vi.fn(async () => makeTimesheetItem({ confirmation: { status: 'disputed' } }));

    const client = {
      hr: {
        self: {
          timesheet: { list, get, confirm, dispute },
        },
      },
    } as unknown as LudyClient;

    const listRes = await loadHrSelfTimesheetList({ client }, { limit: 12 });
    expect(listRes.ok).toBe(true);
    expect(list).toHaveBeenCalledWith({ limit: 12 });

    const getRes = await loadHrSelfTimesheetGet({ client }, { periodId: PERIOD_ID });
    expect(getRes.ok).toBe(true);
    expect(get).toHaveBeenCalledWith({ periodId: PERIOD_ID });

    const confirmRes = await confirmHrSelfTimesheet(
      { client },
      { confirmationId: CONF_ID, expectedSnapshotAt: item.confirmation.snapshotAt },
    );
    expect(confirmRes.ok).toBe(true);
    expect(confirm).toHaveBeenCalledWith({
      confirmationId: CONF_ID,
      expectedSnapshotAt: item.confirmation.snapshotAt,
    });

    confirm.mockRejectedValueOnce({ code: 'HR_TIMESHEET_SNAPSHOT_STALE', status: 409 });
    const staleRes = await confirmHrSelfTimesheet(
      { client },
      { confirmationId: CONF_ID, expectedSnapshotAt: item.confirmation.snapshotAt },
    );
    expect(staleRes).toMatchObject({ ok: false, reason: 'timesheet-snapshot-stale' });

    const disputeRes = await disputeHrSelfTimesheet(
      { client },
      { confirmationId: CONF_ID, reason: 'Missing 0.5 day on 2026-12-16', correctionId: CORR_ID },
    );
    expect(disputeRes.ok).toBe(true);
    expect(dispute).toHaveBeenCalledWith({
      confirmationId: CONF_ID,
      reason: 'Missing 0.5 day on 2026-12-16',
      correctionId: CORR_ID,
    });

    const invalidDispute = await disputeHrSelfTimesheet(
      { client },
      { confirmationId: CONF_ID, reason: '   ' },
    );
    expect(invalidDispute).toEqual({ ok: false, reason: 'dispute-reason-invalid' });
  });
});

describe('Package boundaries, hygiene, i18n parity, and @ludy/kernel-contract Zod sync', () => {
  it('enforces zero forbidden imports, zero console/dash/forbidden copy, and i18n key parity', () => {
    const newAndUpdatedSrc = [
      'src/push/deep-link.ts',
      'src/screens/hr/attendance-ext-model.ts',
      'src/screens/hr/attendance-ext-actions.ts',
      'src/screens/hr/HrAttendanceCorrectionsSection.tsx',
      'src/screens/hr/HrSelfTimesheetSection.tsx',
      'src/screens/hr/i18n-attendance-ext.ts',
      'src/screens/hr/HrAttendanceView.tsx',
      'src/screens/hr/HrWorkspaceScreen.tsx',
    ];

    for (const rel of newAndUpdatedSrc) {
      const content = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      const codeOnly = content
        .split('\n')
        .filter((line) => !line.trim().startsWith('//'))
        .join('\n');
      expect(content.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), rel).toBe(true);
      expect(content, rel).not.toMatch(/[—–]/);
      expect(codeOnly, rel).not.toMatch(/@ludy\/kernel-contract|@ludy\/l10n-vn/);
      expect(codeOnly, rel).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(codeOnly, rel).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly/i);
      expect(content, rel).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    }

    expect(Object.keys(HR_ATTENDANCE_EXT_MESSAGES.vi).sort()).toEqual(
      Object.keys(HR_ATTENDANCE_EXT_MESSAGES.en).sort(),
    );
    for (const [key, viText] of Object.entries(HR_ATTENDANCE_EXT_MESSAGES.vi)) {
      const enText = (HR_ATTENDANCE_EXT_MESSAGES.en as Record<string, string>)[key] ?? '';
      expect(viText.trim(), key).not.toBe('');
      expect(enText.trim(), key).not.toBe('');
      expect(viText.match(/\{\w+\}/g)?.sort() ?? [], key).toEqual(
        enText.match(/\{\w+\}/g)?.sort() ?? [],
      );
    }
  });

  it('validates all built RPC inputs directly against @ludy/kernel-contract Zod schemas', async () => {
    const contract = await loadContract();

    const correction = buildAttendanceCorrectionSubmitInput({
      attendanceDate: '2026-12-16',
      kind: 'client_visit',
      requestedCheckIn: '22:00',
      requestedCheckOut: '06:00',
      checkOutNextDay: true,
      reason: 'Overnight deployment at customer site',
    });
    expect(correction.ok).toBe(true);
    if (correction.ok) {
      expect(contract.zHrSelfAttendanceCorrectionSubmit.safeParse(correction.payload).success).toBe(
        true,
      );
    }

    expect(
      contract.zHrSelfAttendanceCorrectionList.safeParse(
        buildAttendanceCorrectionListInput({ month: '2026-12', limit: 50 }),
      ).success,
    ).toBe(true);

    expect(contract.zHrAttendanceCorrectionRef.safeParse({ requestId: CORR_ID }).success).toBe(true);

    expect(
      contract.zHrSelfTimesheetList.safeParse(buildSelfTimesheetListInput({ limit: 12 })).success,
    ).toBe(true);

    const tsGet = buildSelfTimesheetGetInput({ periodId: PERIOD_ID });
    expect(tsGet.ok).toBe(true);
    if (tsGet.ok) {
      expect(contract.zHrSelfTimesheetGet.safeParse(tsGet.payload).success).toBe(true);
    }

    const tsConfirm = buildSelfTimesheetConfirmInput({
      confirmationId: CONF_ID,
      expectedSnapshotAt: '2026-12-31T08:00:00.000Z',
    });
    expect(tsConfirm.ok).toBe(true);
    if (tsConfirm.ok) {
      expect(contract.zHrSelfTimesheetConfirm.safeParse(tsConfirm.payload).success).toBe(true);
    }

    const tsDisputeWithLink = buildSelfTimesheetDisputeInput({
      confirmationId: CONF_ID,
      reason: 'Missing 0.5 day worked on 2026-12-16',
      correctionId: CORR_ID,
    });
    expect(tsDisputeWithLink.ok).toBe(true);
    if (tsDisputeWithLink.ok) {
      expect(contract.zHrSelfTimesheetDispute.safeParse(tsDisputeWithLink.payload).success).toBe(
        true,
      );
    }

    const tsDisputeWithoutLink = buildSelfTimesheetDisputeInput({
      confirmationId: CONF_ID,
      reason: 'Check holiday OT hours',
    });
    expect(tsDisputeWithoutLink.ok).toBe(true);
    if (tsDisputeWithoutLink.ok) {
      expect(
        contract.zHrSelfTimesheetDispute.safeParse(tsDisputeWithoutLink.payload).success,
      ).toBe(true);
    }
  });
});
