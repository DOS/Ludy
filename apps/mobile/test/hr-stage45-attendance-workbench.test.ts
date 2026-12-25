// SPDX-License-Identifier: AGPL-3.0-only
// Unit, contract-sync, Global Art. 107 & timezone suppression, 5-bucket filtering,
// inline 1-tap correction/OT triage & safe Batch Approve Clean, Ly 4 deterministic checks
// & #1210 Vy-only guard, offline 0-RPC guard, 5-trigger cache purge (gcTime: 0), Ops Pulse
// watches (HR_OPS_PILLS unchanged, rollover &month=YYYY-MM), minHeight: 48 primitives,
// zero forbidden workspace imports, and vi/en i18n parity tests for Stage 45 S45-4 (issue #12892).

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import {
  batchApproveCleanAttendanceWorkbenchItems,
  decideHrAttendanceWorkbenchItem,
  loadHrAttendanceExceptionWorkbench,
  loadHrAttendanceWorkbenchAiStatus,
  requestHrAttendanceWorkbenchBrief,
} from '../src/screens/hr/attendance-workbench-actions.ts';
import {
  attendanceWorkbenchFailureMessageKey,
  buildAttendanceWorkbenchAiStatusInput,
  buildAttendanceWorkbenchBatchApproveCleanInput,
  buildAttendanceWorkbenchBriefInput,
  buildAttendanceWorkbenchReadInput,
  buildAttendanceWorkbenchSingleDecisionInput,
  canRunWorkbenchBatchApprove,
  canTriageWorkbenchItemInline,
  classifyAttendanceWorkbenchError,
  countForWorkbenchBucket,
  currentMonthForPack,
  filterWorkbenchItems,
  formatWorkbenchClockTime,
  HR_ATTENDANCE_EXCEPTION_BUCKET_FILTERS,
  HR_ATTENDANCE_EXCEPTION_BUCKETS,
  HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS,
  HR_ATTENDANCE_WORKBENCH_BATCH_NOTE_MAX,
  HR_ATTENDANCE_WORKBENCH_CHECK_CODES,
  HR_ATTENDANCE_WORKBENCH_CORRECTION_NOTE_MAX,
  HR_ATTENDANCE_WORKBENCH_OT_NOTE_MAX,
  isCleanBatchWorkbenchItem,
  isValidWorkbenchMonth,
  projectWorkbenchItemForPack,
  resolveFocusedWorkbenchMonth,
  selectCleanBatchWorkbenchItems,
  shouldBumpWorkbenchEpochForPurgeTrigger,
  shouldShowVnArt107CapInfo,
  stepWorkbenchMonth,
  workbenchAiModeMessageKey,
  workbenchAiModeTone,
  workbenchAnomalyMessageKey,
  workbenchBucketBadgeMessageKey,
  workbenchBucketBadgeTone,
  workbenchBucketFilterMessageKey,
  workbenchCheckMessageKey,
  workbenchCheckSeverityMessageKey,
  workbenchCheckSeverityTone,
  workbenchPayrollStatusMessageKey,
  workbenchTimesheetStatusMessageKey,
  workbenchTimesheetStatusTone,
  type HrAttendanceExceptionWorkbenchBatchApproveCleanResult,
  type HrAttendanceExceptionWorkbenchBriefResult,
  type HrAttendanceExceptionWorkbenchItem,
  type HrAttendanceExceptionWorkbenchReadResult,
  type HrAttendanceWorkbenchAiMode,
  type HrAttendanceWorkbenchPayrollStatus,
  type HrAttendanceWorkbenchTimesheetStatus,
} from '../src/screens/hr/attendance-workbench-model.ts';
import {
  ATTENDANCE_WORKBENCH_CACHE_PURGE_TRIGGERS,
  clearChildHrQueries,
  HR_ATTENDANCE_WORKBENCH_GC_TIME_MS,
  HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX,
  HR_JOB_PAY_CHANGE_QUERY_PREFIX,
  HR_LEAVE_CALENDAR_QUERY_PREFIX,
  hrAttendanceWorkbenchAiStatusQueryKey,
  hrAttendanceWorkbenchBriefQueryKey,
  hrAttendanceWorkbenchReadQueryKey,
  hrJobPayChangeListQueryKey,
  hrTeamLeaveCalendarReadQueryKey,
  purgeAttendanceWorkbenchQueriesForTrigger,
} from '../src/screens/hr/hr-query-cache.ts';
import { HR_ATTENDANCE_WORKBENCH_MESSAGES } from '../src/screens/hr/i18n-attendance-workbench.ts';
import { HR_OPS_PULSE_MESSAGES } from '../src/screens/hr/i18n-ops-pulse.ts';
import { loadHrTodayAttendanceWorkbenchWatches } from '../src/screens/hr/ops-pulse-actions.ts';
import {
  actionFeedItemTitleKey,
  extractAttendanceWorkbenchMonthFromHref,
  HR_ATTENDANCE_WORKBENCH_WATCH_IDS,
  HR_OPS_PILLS,
  mergeActionFeedWithJobPayWatches,
  projectAttendanceWorkbenchTodayWatches,
  resolveActionFeedNavigation,
} from '../src/screens/hr/ops-pulse-model.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const UUID_C = '33333333-3333-4333-8333-333333333333';
const UUID_D = '44444444-4444-4444-8444-444444444444';
const UUID_E = '55555555-5555-4555-8555-555555555555';

function makeWorkbenchItem(
  overrides: Partial<HrAttendanceExceptionWorkbenchItem> = {},
): HrAttendanceExceptionWorkbenchItem {
  return {
    id: `attendance_correction:${UUID_A}`,
    bucket: 'attendance_correction',
    sourceId: UUID_A,
    employeeId: UUID_C,
    employeeName: 'Nguyen Van A',
    departmentId: UUID_D,
    departmentName: 'Operations',
    workLocationId: UUID_E,
    workLocationName: 'District 1 HQ',
    workDate: '2026-06-15',
    status: 'pending_l1',
    hours: null,
    canAct: true,
    isSelf: false,
    batchEligible: true,
    capRisk: false,
    capNearRisk: false,
    capRiskDetail: null,
    anomalyKind: null,
    correctionKind: 'missing_checkout',
    dayType: null,
    isNight: null,
    creditToCompOff: null,
    cleanMatch: true,
    missingCheckoutCount: null,
    checkedInAt: '2026-06-15T01:30:00.000Z',
    checkedOutAt: '2026-06-15T10:30:00.000Z',
    createdAt: '2026-06-15T11:00:00.000Z',
    ...overrides,
  };
}

describe('Stage 45 S45-4: Contract Schema Sync & Payload Builders', () => {
  it('aligns buckets, Ly check codes, batch max, and Zod schemas with kernel-contract Stage 45', async () => {
    const stage45Url = pathToFileURL(
      join(REPO_ROOT, 'packages/kernel-contract/src/hr-stage45.ts'),
    ).href;
    const stage45 = (await import(stage45Url)) as {
      HR_ATTENDANCE_EXCEPTION_BUCKETS: readonly string[];
      HR_ATTENDANCE_WORKBENCH_CHECK_CODES: readonly string[];
      HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS: number;
      zHrAttendanceExceptionWorkbenchReadInput: { safeParse: (v: unknown) => { success: boolean } };
      zHrAttendanceExceptionWorkbenchBatchApproveCleanInput: {
        safeParse: (v: unknown) => { success: boolean };
      };
      zHrAttendanceExceptionWorkbenchAiStatusInput: {
        safeParse: (v: unknown) => { success: boolean };
      };
      zHrAttendanceExceptionWorkbenchBriefInput: {
        safeParse: (v: unknown) => { success: boolean };
      };
    };

    const attendanceUrl = pathToFileURL(
      join(REPO_ROOT, 'packages/kernel-contract/src/hr-attendance.ts'),
    ).href;
    const attendanceContract = (await import(attendanceUrl)) as {
      zHrAttendanceCorrectionDecide: { safeParse: (v: unknown) => { success: boolean } };
    };

    const overtimeUrl = pathToFileURL(
      join(REPO_ROOT, 'packages/kernel-contract/src/hr-overtime.ts'),
    ).href;
    const overtimeContract = (await import(overtimeUrl)) as {
      zHrOvertimeDecide: { safeParse: (v: unknown) => { success: boolean } };
    };

    expect([...HR_ATTENDANCE_EXCEPTION_BUCKETS]).toEqual([
      ...stage45.HR_ATTENDANCE_EXCEPTION_BUCKETS,
    ]);
    expect([...HR_ATTENDANCE_WORKBENCH_CHECK_CODES]).toEqual([
      ...stage45.HR_ATTENDANCE_WORKBENCH_CHECK_CODES,
    ]);
    expect(HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS).toBe(
      stage45.HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS,
    );

    const readBuilt = buildAttendanceWorkbenchReadInput({
      month: '2026-06',
      legalEntityId: UUID_B,
      departmentId: UUID_D,
      bucket: 'pending_overtime',
    });
    expect(readBuilt.ok).toBe(true);
    if (readBuilt.ok) {
      expect(
        stage45.zHrAttendanceExceptionWorkbenchReadInput.safeParse(readBuilt.payload).success,
      ).toBe(true);
    }
    expect(buildAttendanceWorkbenchReadInput({ month: '2026-13' })).toEqual({
      ok: false,
      reason: 'invalid-month',
    });

    const aiStatusBuilt = buildAttendanceWorkbenchAiStatusInput({
      month: '2026-06',
      legalEntityId: UUID_B,
      departmentId: UUID_D,
    });
    expect(aiStatusBuilt.ok).toBe(true);
    if (aiStatusBuilt.ok) {
      expect(
        stage45.zHrAttendanceExceptionWorkbenchAiStatusInput.safeParse(aiStatusBuilt.payload)
          .success,
      ).toBe(true);
    }

    const briefBuilt = buildAttendanceWorkbenchBriefInput({
      month: '2026-06',
      legalEntityId: UUID_B,
      departmentId: UUID_D,
      lang: 'vi',
      checksOnly: true,
      withAi: false,
    });
    expect(briefBuilt.ok).toBe(true);
    if (briefBuilt.ok) {
      expect(
        stage45.zHrAttendanceExceptionWorkbenchBriefInput.safeParse(briefBuilt.payload).success,
      ).toBe(true);
    }

    const corrItem = makeWorkbenchItem({
      id: `attendance_correction:${UUID_A}`,
      bucket: 'attendance_correction',
      sourceId: UUID_A,
      status: 'pending_l1',
    });
    const otItem = makeWorkbenchItem({
      id: `pending_overtime:${UUID_B}`,
      bucket: 'pending_overtime',
      sourceId: UUID_B,
      status: 'pending_final',
      hours: '2.5',
    });

    const batchBuilt = buildAttendanceWorkbenchBatchApproveCleanInput({
      month: '2026-06',
      legalEntityId: UUID_E,
      items: [corrItem, otItem],
      viewerCapability: 'admin',
      note: 'Clean batch ok',
    });
    expect(batchBuilt.ok).toBe(true);
    if (batchBuilt.ok) {
      expect(batchBuilt.count).toBe(2);
      expect(
        stage45.zHrAttendanceExceptionWorkbenchBatchApproveCleanInput.safeParse(batchBuilt.payload)
          .success,
      ).toBe(true);
    }

    const corrDecision = buildAttendanceWorkbenchSingleDecisionInput({
      item: corrItem,
      decision: 'approve',
      note: 'Verified',
    });
    expect(corrDecision.ok).toBe(true);
    if (corrDecision.ok) {
      expect(corrDecision.route).toBe('correction.approveL1');
      expect(
        attendanceContract.zHrAttendanceCorrectionDecide.safeParse(corrDecision.payload).success,
      ).toBe(true);
    }

    const otDecision = buildAttendanceWorkbenchSingleDecisionInput({
      item: otItem,
      decision: 'approve',
      note: 'Final OK',
    });
    expect(otDecision.ok).toBe(true);
    if (otDecision.ok) {
      expect(otDecision.route).toBe('overtime.approveFinal');
      expect(overtimeContract.zHrOvertimeDecide.safeParse(otDecision.payload).success).toBe(true);
    }
  });
});

describe('Stage 45 S45-4: Global Pack Suppression, Timezone & Bucket Helpers', () => {
  it('suppresses Vietnam Art. 107 caps on Global pack and uses org IANA timezone without hardcoded +07:00', () => {
    expect(shouldShowVnArt107CapInfo({ isGlobalPack: false, localizationPack: 'vn' })).toBe(true);
    expect(shouldShowVnArt107CapInfo({ isGlobalPack: true, localizationPack: 'global' })).toBe(
      false,
    );
    expect(shouldShowVnArt107CapInfo(null, 'global')).toBe(false);
    expect(shouldShowVnArt107CapInfo(null, 'vn')).toBe(true);

    const flaggedOt = makeWorkbenchItem({
      bucket: 'pending_overtime',
      capRisk: true,
      capNearRisk: true,
      capRiskDetail: {
        exceedsDailyCombined12h: true,
        exceedsMonthly40h: false,
        nearMonthly40h: true,
        exceedsAnnualCap: false,
        nearAnnualCap: false,
        dailyCombinedHours: '13.5',
        monthlyOtHours: '36',
        annualOtHours: '120',
        annualCapHours: 200,
        warningCodes: ['daily_combined_12h_exceeded'],
      },
    });
    const globalProjected = projectWorkbenchItemForPack(flaggedOt, true);
    expect(globalProjected.capRisk).toBe(false);
    expect(globalProjected.capNearRisk).toBe(false);
    expect(globalProjected.capRiskDetail).toBeNull();

    const vnProjected = projectWorkbenchItemForPack(flaggedOt, false);
    expect(vnProjected.capRisk).toBe(true);
    expect(vnProjected.capRiskDetail?.annualCapHours).toBe(200);

    // Month rollover boundary: 2026-06-30T22:30:00Z is 2026-07 in Asia/Ho_Chi_Minh (+7) but 2026-06 in America/New_York (-4) & UTC
    const boundaryDate = new Date('2026-06-30T22:30:00.000Z');
    expect(currentMonthForPack('vn', 'Asia/Ho_Chi_Minh', boundaryDate)).toBe('2026-07');
    expect(currentMonthForPack('global', 'America/New_York', boundaryDate)).toBe('2026-06');
    expect(currentMonthForPack('global', undefined, boundaryDate)).toBe('2026-06');

    expect(isValidWorkbenchMonth('2026-06')).toBe(true);
    expect(isValidWorkbenchMonth('2026-00')).toBe(false);
    expect(resolveFocusedWorkbenchMonth('2026-05')).toBe('2026-05');
    expect(resolveFocusedWorkbenchMonth(null)).toBeNull();
    expect(resolveFocusedWorkbenchMonth('2026-99')).toBeNull();
    expect(stepWorkbenchMonth('2026-01', -1)).toBe('2025-12');
    expect(stepWorkbenchMonth('2026-12', 1)).toBe('2027-01');

    // Clock formatting honors orgTimezone instead of +07:00
    expect(formatWorkbenchClockTime('2026-06-15T12:30:00.000Z', 'UTC', 'en')).toBe('12:30');
    expect(formatWorkbenchClockTime('2026-06-15T12:30:00.000Z', 'America/New_York', 'en')).toBe(
      '08:30',
    );
    expect(formatWorkbenchClockTime('2026-06-15T12:30:00.000Z', 'Asia/Ho_Chi_Minh', 'vi')).toBe(
      '19:30',
    );
    expect(formatWorkbenchClockTime('not-a-date', 'UTC', 'en')).toBe('');
  });

  it('filters all 5 buckets, counts totals, and maps every badge/status/check/mode helper', () => {
    const items = HR_ATTENDANCE_EXCEPTION_BUCKETS.map((bucket, idx) =>
      makeWorkbenchItem({
        id: `${bucket}:${idx}`,
        bucket,
      }),
    );
    expect(filterWorkbenchItems(items, 'all')).toHaveLength(5);
    for (const bucket of HR_ATTENDANCE_EXCEPTION_BUCKETS) {
      expect(filterWorkbenchItems(items, bucket)).toHaveLength(1);
      expect(workbenchBucketBadgeMessageKey(bucket)).toBe(
        `hr.attendanceWorkbench.card.bucketBadge.${bucket}`,
      );
      expect(['danger', 'warn', 'info']).toContain(workbenchBucketBadgeTone(bucket));
    }
    for (const filter of HR_ATTENDANCE_EXCEPTION_BUCKET_FILTERS) {
      expect(workbenchBucketFilterMessageKey(filter)).toBe(
        `hr.attendanceWorkbench.card.buckets.${filter}`,
      );
    }

    const counts = {
      missing_checkout: 2,
      geofence_kiosk_anomaly: 1,
      attendance_correction: 3,
      pending_overtime: 4,
      timesheet_dispute: 1,
      total: 11,
      cleanApprovableCount: 5,
    };
    expect(countForWorkbenchBucket(counts, 'all')).toBe(11);
    expect(countForWorkbenchBucket(counts, 'missing_checkout')).toBe(2);
    expect(countForWorkbenchBucket(counts, 'pending_overtime')).toBe(4);
    expect(countForWorkbenchBucket(null, 'all')).toBe(0);

    expect(workbenchAnomalyMessageKey('geofence_outside')).toBe(
      'hr.attendanceWorkbench.card.anomaly.geofence_outside',
    );
    expect(workbenchAnomalyMessageKey('kiosk_offline_pending')).toBe(
      'hr.attendanceWorkbench.card.anomaly.kiosk_offline_pending',
    );
    expect(workbenchAnomalyMessageKey('attendance_exception_pending')).toBe(
      'hr.attendanceWorkbench.card.anomaly.attendance_exception_pending',
    );

    const tsStatuses: readonly HrAttendanceWorkbenchTimesheetStatus[] = [
      'not_published',
      'draft',
      'published',
      'locked',
    ];
    for (const s of tsStatuses) {
      expect(workbenchTimesheetStatusMessageKey(s)).toBe(
        `hr.attendanceWorkbench.card.readiness.timesheetStatus.${s}`,
      );
      expect(['success', 'warn', 'info']).toContain(workbenchTimesheetStatusTone(s));
    }

    const prStatuses: readonly HrAttendanceWorkbenchPayrollStatus[] = [
      'none',
      'draft',
      'calculated',
      'approved',
      'paid',
      'closed',
    ];
    for (const s of prStatuses) {
      expect(workbenchPayrollStatusMessageKey(s)).toBe(
        `hr.attendanceWorkbench.card.readiness.payrollStatus.${s}`,
      );
    }

    for (const code of HR_ATTENDANCE_WORKBENCH_CHECK_CODES) {
      expect(workbenchCheckMessageKey(code)).toBe(`hr.attendanceWorkbench.ly.check.${code}`);
    }
    expect(workbenchCheckSeverityTone('info')).toBe('info');
    expect(workbenchCheckSeverityTone('warn')).toBe('warn');
    expect(workbenchCheckSeverityTone('block')).toBe('danger');
    expect(workbenchCheckSeverityMessageKey('block')).toBe('hr.attendanceWorkbench.ly.severity.block');

    const aiModes: readonly HrAttendanceWorkbenchAiMode[] = [
      'used',
      'off',
      'over_budget',
      'rate_limited',
      'refused',
      'unavailable',
      'not_requested',
    ];
    for (const mode of aiModes) {
      expect(workbenchAiModeMessageKey(mode)).toBe(`hr.attendanceWorkbench.ly.mode.${mode}`);
      expect(['success', 'warn', 'info']).toContain(workbenchAiModeTone(mode));
    }

    expect(classifyAttendanceWorkbenchError({ code: 'RATE_LIMITED', status: 429 }).reason).toBe(
      'rate-limited',
    );
    expect(classifyAttendanceWorkbenchError({ code: 'HR_SELF_APPROVAL_BLOCKED' }).reason).toBe(
      'self-blocked',
    );
    expect(classifyAttendanceWorkbenchError({ code: 'HR_LEAVE_REQUEST_SELF_APPROVAL' }).reason).toBe(
      'self-blocked',
    );
    expect(classifyAttendanceWorkbenchError({ code: 'HR_TIMESHEET_LOCKED' }).reason).toBe(
      'period-locked',
    );
    expect(classifyAttendanceWorkbenchError({ code: 'HR_TIMESHEET_PERIOD_LOCKED' }).reason).toBe(
      'period-locked',
    );
    expect(classifyAttendanceWorkbenchError({ code: 'HR_PAYROLL_PERIOD_LOCKED' }).reason).toBe(
      'period-locked',
    );
    expect(classifyAttendanceWorkbenchError({ code: 'HR_OVERTIME_INVALID_STATE' }).reason).toBe(
      'conflict',
    );
    expect(attendanceWorkbenchFailureMessageKey('period-locked')).toBe(
      'hr.attendanceWorkbench.error.periodLocked',
    );
    expect(attendanceWorkbenchFailureMessageKey('self-blocked')).toBe(
      'hr.attendanceWorkbench.card.selfBlocked',
    );
  });
});

describe('Stage 45 S45-4: Clean Batch Selection & Inline 1-Tap Routing', () => {
  it('selects only clean eligible items, deduplicates, caps at 100, and forbids branch_manager batch', () => {
    expect(canRunWorkbenchBatchApprove('admin')).toBe(true);
    expect(canRunWorkbenchBatchApprove('l1_manager')).toBe(true);
    expect(canRunWorkbenchBatchApprove('operational_delegate')).toBe(true);
    expect(canRunWorkbenchBatchApprove('branch_manager')).toBe(false);

    const cleanCorr = makeWorkbenchItem({
      id: `attendance_correction:${UUID_A}`,
      bucket: 'attendance_correction',
      sourceId: UUID_A,
    });
    const dupCorr = makeWorkbenchItem({
      id: `attendance_correction:${UUID_A}:dup`,
      bucket: 'attendance_correction',
      sourceId: UUID_A,
    });
    const cleanOt = makeWorkbenchItem({
      id: `pending_overtime:${UUID_B}`,
      bucket: 'pending_overtime',
      sourceId: UUID_B,
      status: 'pending_l1',
      hours: '2',
    });
    const selfItem = makeWorkbenchItem({
      id: `attendance_correction:${UUID_C}`,
      sourceId: UUID_C,
      isSelf: true,
    });
    const capRiskOt = makeWorkbenchItem({
      id: `pending_overtime:${UUID_D}`,
      bucket: 'pending_overtime',
      sourceId: UUID_D,
      capRisk: true,
    });
    const disputeItem = makeWorkbenchItem({
      id: `timesheet_dispute:${UUID_E}`,
      bucket: 'timesheet_dispute',
      sourceId: UUID_E,
      batchEligible: true,
    });

    expect(isCleanBatchWorkbenchItem(cleanCorr)).toBe(true);
    expect(isCleanBatchWorkbenchItem(cleanOt)).toBe(true);
    expect(isCleanBatchWorkbenchItem(selfItem)).toBe(false);
    expect(isCleanBatchWorkbenchItem(capRiskOt)).toBe(false);
    expect(isCleanBatchWorkbenchItem(disputeItem)).toBe(false);

    const selected = selectCleanBatchWorkbenchItems(
      [cleanCorr, dupCorr, cleanOt, selfItem, capRiskOt, disputeItem],
      'admin',
    );
    expect(selected.correctionIds).toEqual([UUID_A]);
    expect(selected.overtimeIds).toEqual([UUID_B]);
    expect(selected.totalEligibleCount).toBe(2);
    expect(selected.submittableCount).toBe(2);
    expect(selected.remainingAboveLimitCount).toBe(0);

    // Branch manager cannot batch approve
    expect(selectCleanBatchWorkbenchItems([cleanCorr, cleanOt], 'branch_manager').submittableCount).toBe(0);
    expect(
      buildAttendanceWorkbenchBatchApproveCleanInput({
        month: '2026-06',
        items: [cleanCorr],
        viewerCapability: 'branch_manager',
      }),
    ).toEqual({ ok: false, reason: 'forbidden' });

    // Cap at 100 combined items
    const manyItems = Array.from({ length: 115 }, (_, idx) => {
      const hex = idx.toString(16).padStart(12, '0');
      const sourceId = `11111111-1111-4111-8111-${hex}`;
      const bucket = idx < 60 ? 'attendance_correction' : 'pending_overtime';
      return makeWorkbenchItem({
        id: `${bucket}:${sourceId}`,
        bucket,
        sourceId,
      });
    });
    const capped = selectCleanBatchWorkbenchItems(manyItems, 'l1_manager');
    expect(capped.correctionIds).toHaveLength(60);
    expect(capped.overtimeIds).toHaveLength(40);
    expect(capped.submittableCount).toBe(HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS);
    expect(capped.remainingAboveLimitCount).toBe(15);

    // Note bounds validation
    expect(
      buildAttendanceWorkbenchBatchApproveCleanInput({
        month: '2026-06',
        items: [cleanCorr],
        note: 'x'.repeat(HR_ATTENDANCE_WORKBENCH_BATCH_NOTE_MAX + 1),
      }),
    ).toEqual({ ok: false, reason: 'note-invalid' });
    expect(
      buildAttendanceWorkbenchBatchApproveCleanInput({
        month: '2026-06',
        items: [selfItem, capRiskOt],
      }),
    ).toEqual({ ok: false, reason: 'empty-batch' });
  });

  it('routes inline 1-tap approve/reject by bucket & stage, blocks self-approval, and validates note bounds', () => {
    const corrPending = makeWorkbenchItem({
      bucket: 'attendance_correction',
      sourceId: UUID_A,
      status: 'pending',
    });
    const corrFinal = makeWorkbenchItem({
      bucket: 'attendance_correction',
      sourceId: UUID_B,
      status: 'pending_final',
    });
    const otL1 = makeWorkbenchItem({
      bucket: 'pending_overtime',
      sourceId: UUID_C,
      status: 'pending_l1',
    });
    const otFinal = makeWorkbenchItem({
      bucket: 'pending_overtime',
      sourceId: UUID_D,
      status: 'pending_final',
    });
    const selfItem = makeWorkbenchItem({ isSelf: true });
    const missingItem = makeWorkbenchItem({ bucket: 'missing_checkout' });

    expect(canTriageWorkbenchItemInline(corrPending)).toBe(true);
    expect(canTriageWorkbenchItemInline(otL1)).toBe(true);
    expect(canTriageWorkbenchItemInline(selfItem)).toBe(false);
    expect(canTriageWorkbenchItemInline(missingItem)).toBe(false);

    expect(
      buildAttendanceWorkbenchSingleDecisionInput({ item: corrPending, decision: 'approve' }),
    ).toEqual({ ok: true, route: 'correction.approveL1', payload: { requestId: UUID_A } });
    expect(
      buildAttendanceWorkbenchSingleDecisionInput({ item: corrFinal, decision: 'approve' }),
    ).toEqual({ ok: true, route: 'correction.approveFinal', payload: { requestId: UUID_B } });
    expect(
      buildAttendanceWorkbenchSingleDecisionInput({
        item: corrPending,
        decision: 'reject',
        note: 'No proof',
      }),
    ).toEqual({
      ok: true,
      route: 'correction.reject',
      payload: { requestId: UUID_A, note: 'No proof' },
    });
    expect(
      buildAttendanceWorkbenchSingleDecisionInput({ item: otL1, decision: 'approve' }),
    ).toEqual({ ok: true, route: 'overtime.approveL1', payload: { requestId: UUID_C } });
    expect(
      buildAttendanceWorkbenchSingleDecisionInput({ item: otFinal, decision: 'approve' }),
    ).toEqual({ ok: true, route: 'overtime.approveFinal', payload: { requestId: UUID_D } });
    expect(
      buildAttendanceWorkbenchSingleDecisionInput({ item: otL1, decision: 'reject', note: 'Cap' }),
    ).toEqual({
      ok: true,
      route: 'overtime.reject',
      payload: { requestId: UUID_C, note: 'Cap' },
    });

    expect(
      buildAttendanceWorkbenchSingleDecisionInput({ item: selfItem, decision: 'approve' }),
    ).toEqual({ ok: false, reason: 'self-blocked' });
    expect(
      buildAttendanceWorkbenchSingleDecisionInput({ item: missingItem, decision: 'approve' }),
    ).toEqual({ ok: false, reason: 'not-actionable' });
    expect(
      buildAttendanceWorkbenchSingleDecisionInput({
        item: corrPending,
        decision: 'approve',
        note: 'n'.repeat(HR_ATTENDANCE_WORKBENCH_CORRECTION_NOTE_MAX + 1),
      }),
    ).toEqual({ ok: false, reason: 'note-invalid' });
    expect(
      buildAttendanceWorkbenchSingleDecisionInput({
        item: otL1,
        decision: 'approve',
        note: 'n'.repeat(HR_ATTENDANCE_WORKBENCH_OT_NOTE_MAX + 1),
      }),
    ).toEqual({ ok: false, reason: 'note-invalid' });
    expect(
      buildAttendanceWorkbenchSingleDecisionInput({
        item: otL1,
        decision: 'approve',
        note: 'bad\u0000note',
      }),
    ).toEqual({ ok: false, reason: 'note-invalid' });
  });
});

describe('Stage 45 S45-4: Strict Offline 0-RPC Guard & Exact Online RPC Wiring', () => {
  it('fires 0 RPCs across every Stage 45 action when offline and calls exact RPCs when online', async () => {
    const wbRead = vi.fn(async () => ({}) as HrAttendanceExceptionWorkbenchReadResult);
    const wbAiStatus = vi.fn(async () => ({ aiStopped: false, aiBudgetSpent: false }));
    const wbBrief = vi.fn(async () => ({}) as HrAttendanceExceptionWorkbenchBriefResult);
    const wbBatch = vi.fn(
      async () =>
        ({
          legalEntityId: UUID_E,
          month: '2026-06',
          approvedCorrectionIds: [UUID_A],
          approvedOvertimeIds: [UUID_B],
          skipped: [],
        }) as HrAttendanceExceptionWorkbenchBatchApproveCleanResult,
    );
    const corrApproveL1 = vi.fn(async () => ({ requestId: UUID_A, status: 'pending_final' as const }));
    const corrApproveFinal = vi.fn(async () => ({ requestId: UUID_A, status: 'approved' as const }));
    const corrReject = vi.fn(async () => ({ requestId: UUID_A, status: 'rejected' as const }));
    const otApproveL1 = vi.fn(async () => ({ requestId: UUID_B, status: 'pending_final' as const }));
    const otApproveFinal = vi.fn(async () => ({ requestId: UUID_B, status: 'approved' as const }));
    const otReject = vi.fn(async () => ({ requestId: UUID_B, status: 'rejected' as const }));

    const client = {
      hr: {
        attendance: {
          exceptionWorkbench: {
            read: wbRead,
            aiStatus: wbAiStatus,
            brief: wbBrief,
            batchApproveClean: wbBatch,
          },
          corrections: {
            approveL1: corrApproveL1,
            approveFinal: corrApproveFinal,
            reject: corrReject,
          },
        },
        overtimeRequests: {
          approveL1: otApproveL1,
          approveFinal: otApproveFinal,
          reject: otReject,
        },
      },
    } as unknown as LudyClient;

    const corrL1 = makeWorkbenchItem({
      bucket: 'attendance_correction',
      sourceId: UUID_A,
      status: 'pending_l1',
    });
    const corrFinal = makeWorkbenchItem({
      bucket: 'attendance_correction',
      sourceId: UUID_A,
      status: 'pending_final',
    });
    const otL1 = makeWorkbenchItem({
      bucket: 'pending_overtime',
      sourceId: UUID_B,
      status: 'pending_l1',
    });
    const otFinal = makeWorkbenchItem({
      bucket: 'pending_overtime',
      sourceId: UUID_B,
      status: 'pending_final',
    });

    // Offline: strictly 0 RPCs
    expect(await loadHrAttendanceExceptionWorkbench({ client, isOffline: true }, { month: '2026-06' })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(await loadHrAttendanceWorkbenchAiStatus({ client, isOffline: true }, { month: '2026-06' })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(
      await requestHrAttendanceWorkbenchBrief(
        { client, isOffline: true },
        { month: '2026-06', lang: 'vi', checksOnly: true, withAi: false },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await decideHrAttendanceWorkbenchItem(
        { client, isOffline: true },
        { item: corrL1, decision: 'approve' },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await decideHrAttendanceWorkbenchItem(
        { client, isOffline: true },
        { item: otL1, decision: 'reject', note: 'Cap' },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await batchApproveCleanAttendanceWorkbenchItems(
        { client, isOffline: true },
        { month: '2026-06', items: [corrL1, otL1] },
      ),
    ).toEqual({ ok: false, reason: 'offline' });

    expect(wbRead).not.toHaveBeenCalled();
    expect(wbAiStatus).not.toHaveBeenCalled();
    expect(wbBrief).not.toHaveBeenCalled();
    expect(wbBatch).not.toHaveBeenCalled();
    expect(corrApproveL1).not.toHaveBeenCalled();
    expect(corrApproveFinal).not.toHaveBeenCalled();
    expect(corrReject).not.toHaveBeenCalled();
    expect(otApproveL1).not.toHaveBeenCalled();
    expect(otApproveFinal).not.toHaveBeenCalled();
    expect(otReject).not.toHaveBeenCalled();

    // Online: exact RPCs
    expect(
      (await loadHrAttendanceExceptionWorkbench({ client, isOffline: false }, { month: '2026-06' })).ok,
    ).toBe(true);
    expect(
      (await loadHrAttendanceWorkbenchAiStatus({ client, isOffline: false }, { month: '2026-06' })).ok,
    ).toBe(true);
    expect(
      (
        await requestHrAttendanceWorkbenchBrief(
          { client, isOffline: false },
          { month: '2026-06', lang: 'en', checksOnly: false, withAi: true },
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await decideHrAttendanceWorkbenchItem(
          { client, isOffline: false },
          { item: corrL1, decision: 'approve' },
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await decideHrAttendanceWorkbenchItem(
          { client, isOffline: false },
          { item: corrFinal, decision: 'approve' },
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await decideHrAttendanceWorkbenchItem(
          { client, isOffline: false },
          { item: corrL1, decision: 'reject', note: 'Missing stamp' },
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await decideHrAttendanceWorkbenchItem(
          { client, isOffline: false },
          { item: otL1, decision: 'approve' },
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await decideHrAttendanceWorkbenchItem(
          { client, isOffline: false },
          { item: otFinal, decision: 'approve' },
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await decideHrAttendanceWorkbenchItem(
          { client, isOffline: false },
          { item: otL1, decision: 'reject', note: 'Over cap' },
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await batchApproveCleanAttendanceWorkbenchItems(
          { client, isOffline: false },
          { month: '2026-06', items: [corrL1, otL1], viewerCapability: 'admin' },
        )
      ).ok,
    ).toBe(true);

    expect(wbRead).toHaveBeenCalledTimes(1);
    expect(wbAiStatus).toHaveBeenCalledTimes(1);
    expect(wbBrief).toHaveBeenCalledTimes(1);
    expect(wbBatch).toHaveBeenCalledTimes(1);
    expect(corrApproveL1).toHaveBeenCalledTimes(1);
    expect(corrApproveFinal).toHaveBeenCalledTimes(1);
    expect(corrReject).toHaveBeenCalledTimes(1);
    expect(otApproveL1).toHaveBeenCalledTimes(1);
    expect(otApproveFinal).toHaveBeenCalledTimes(1);
    expect(otReject).toHaveBeenCalledTimes(1);
  });
});

describe('Stage 45 S45-4: 5-Trigger Cache Purge of HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX (gcTime: 0)', () => {
  it('purges all attendance-workbench query keys across all 5 triggers while preserving unrelated caches', () => {
    expect(HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX).toEqual(['hr', 'attendance-workbench']);
    expect(HR_ATTENDANCE_WORKBENCH_GC_TIME_MS).toBe(0);
    expect(ATTENDANCE_WORKBENCH_CACHE_PURGE_TRIGGERS).toEqual([
      'lock',
      'tab-leave',
      'app-background',
      'org-switch',
      'session-inactive',
    ]);

    for (const trigger of ATTENDANCE_WORKBENCH_CACHE_PURGE_TRIGGERS) {
      expect(shouldBumpWorkbenchEpochForPurgeTrigger(trigger)).toBe(true);
      const qc = new QueryClient();
      const readKey = hrAttendanceWorkbenchReadQueryKey(
        'https://ludy.example',
        'acme',
        'u1',
        '2026-06',
      );
      const aiKey = hrAttendanceWorkbenchAiStatusQueryKey(
        'https://ludy.example',
        'acme',
        'u1',
        '2026-06',
      );
      const briefKey = hrAttendanceWorkbenchBriefQueryKey(
        'https://ludy.example',
        'acme',
        'u1',
        '2026-06',
      );
      const unrelatedKey = ['hr', 'holidays', 'https://ludy.example', 'acme'] as const;

      qc.setQueryData(readKey, { items: [] });
      qc.setQueryData(aiKey, { aiStopped: false });
      qc.setQueryData(briefKey, { summary: 'ok' });
      qc.setQueryData(unrelatedKey, { keep: true });

      expect(purgeAttendanceWorkbenchQueriesForTrigger(qc, trigger)).toBe(trigger);

      expect(qc.getQueryData(readKey)).toBeUndefined();
      expect(qc.getQueryData(aiKey)).toBeUndefined();
      expect(qc.getQueryData(briefKey)).toBeUndefined();
      expect(qc.getQueryData(unrelatedKey)).toEqual({ keep: true });
    }

    // clearChildHrQueries purges Stage 43, Stage 44, and Stage 45 prefixes together
    const qc = new QueryClient();
    const jobPayKey = hrJobPayChangeListQueryKey('https://ludy.example', 'acme', 'u1', 'pending');
    const calKey = hrTeamLeaveCalendarReadQueryKey(
      'https://ludy.example',
      'acme',
      'u1',
      '2026-06-01',
      '2026-06-14',
      'two_week',
    );
    const wbKey = hrAttendanceWorkbenchReadQueryKey('https://ludy.example', 'acme', 'u1', '2026-06');
    qc.setQueryData(jobPayKey, [1]);
    qc.setQueryData(calKey, { entries: [] });
    qc.setQueryData(wbKey, { items: [] });

    clearChildHrQueries(qc, 'https://ludy.example', 'acme', 'lock');

    expect(qc.getQueryData(jobPayKey)).toBeUndefined();
    expect(qc.getQueryData(calKey)).toBeUndefined();
    expect(qc.getQueryData(wbKey)).toBeUndefined();
    expect(HR_JOB_PAY_CHANGE_QUERY_PREFIX).toEqual(['hr', 'job-pay-change']);
    expect(HR_LEAVE_CALENDAR_QUERY_PREFIX).toEqual(['hr', 'leave-calendar']);

    // Query keys differentiate by department, bucket, locale, and checksOnly
    expect(
      hrAttendanceWorkbenchReadQueryKey('https://ludy.example', 'acme', 'u1', '2026-06', UUID_D, 'all'),
    ).not.toEqual(
      hrAttendanceWorkbenchReadQueryKey('https://ludy.example', 'acme', 'u1', '2026-06', UUID_E, 'all'),
    );
    expect(
      hrAttendanceWorkbenchAiStatusQueryKey('https://ludy.example', 'acme', 'u1', '2026-06', UUID_D),
    ).not.toEqual(
      hrAttendanceWorkbenchAiStatusQueryKey('https://ludy.example', 'acme', 'u1', '2026-06', UUID_E),
    );
    expect(
      hrAttendanceWorkbenchBriefQueryKey('https://ludy.example', 'acme', 'u1', '2026-06', UUID_D, 'vi', true),
    ).not.toEqual(
      hrAttendanceWorkbenchBriefQueryKey('https://ludy.example', 'acme', 'u1', '2026-06', UUID_D, 'en', true),
    );
    expect(
      hrAttendanceWorkbenchBriefQueryKey('https://ludy.example', 'acme', 'u1', '2026-06', UUID_D, 'vi', true),
    ).not.toEqual(
      hrAttendanceWorkbenchBriefQueryKey('https://ludy.example', 'acme', 'u1', '2026-06', UUID_D, 'vi', false),
    );
  });

  it('verifies static wiring of gcTime: HR_ATTENDANCE_WORKBENCH_GC_TIME_MS and all 5 purge triggers', () => {
    const workspaceSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrWorkspaceScreen.tsx'),
      'utf8',
    );
    expect(workspaceSrc).toContain('HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX');
    expect(workspaceSrc).toContain("purgeAttendanceWorkbenchQueriesForTrigger(qc, 'org-switch')");
    expect(workspaceSrc).toContain("purgeAttendanceWorkbenchQueriesForTrigger(qc, 'tab-leave')");
    expect(workspaceSrc).toContain("purgeAttendanceWorkbenchQueriesForTrigger(qc, 'app-background')");
    expect(workspaceSrc).toContain("purgeAttendanceWorkbenchQueriesForTrigger(qc, 'lock')");
    expect(workspaceSrc).toContain(
      "purgeAttendanceWorkbenchQueriesForTrigger(qc, 'session-inactive')",
    );

    const cardSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrAttendanceExceptionsCard.tsx'),
      'utf8',
    );
    expect(cardSrc).toContain('gcTime: HR_ATTENDANCE_WORKBENCH_GC_TIME_MS');
    expect(cardSrc).toContain("purgeWithTrigger('org-switch')");
    expect(cardSrc).toContain("purgeWithTrigger('tab-leave')");
    expect(cardSrc).toContain("purgeWithTrigger('app-background')");
    expect(cardSrc).toContain("purgeWithTrigger('lock')");
    expect(cardSrc).toContain("purgeWithTrigger('session-inactive')");

    const teamConsoleSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrTeamConsoleView.tsx'),
      'utf8',
    );
    expect(teamConsoleSrc).toContain('<HrAttendanceExceptionsCard');
    expect(teamConsoleSrc).toContain("purgeAttendanceWorkbenchQueriesForTrigger(qc, 'org-switch')");
    expect(teamConsoleSrc).toContain("purgeAttendanceWorkbenchQueriesForTrigger(qc, 'tab-leave')");

    const opsPulseSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrOpsPulseSection.tsx'),
      'utf8',
    );
    expect(opsPulseSrc).toContain('<HrAttendanceExceptionsCard');
    expect(opsPulseSrc).toContain('todayAttendanceWatchesQuery');
    expect(opsPulseSrc).toContain('loadHrTodayAttendanceWorkbenchWatches');

    const opsCommandSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrOpsCommandView.tsx'),
      'utf8',
    );
    expect(opsCommandSrc).toContain("purgeAttendanceWorkbenchQueriesForTrigger(qc, 'tab-leave')");
  });
});

describe('Stage 45 S45-4: Ops Pulse Watches, Rollover Month & Unchanged HR_OPS_PILLS', () => {
  it('keeps HR_OPS_PILLS unchanged and pins exact Stage 45 server watch IDs and hrefs (including &month=YYYY-MM)', async () => {
    expect(HR_OPS_PILLS).toEqual(['pulse', 'payroll-close', 'recruiting']);
    expect(HR_ATTENDANCE_WORKBENCH_WATCH_IDS).toEqual([
      'hr-attendance-exceptions-pending',
      'hr-attendance-pre-payroll-unfrozen',
    ]);

    // Pin against server emission in modules/hr/src/today.ts
    const serverTodaySrc = readFileSync(join(REPO_ROOT, 'modules/hr/src/today.ts'), 'utf8');
    expect(serverTodaySrc).toContain("id: 'hr-attendance-exceptions-pending'");
    expect(serverTodaySrc).toContain("id: 'hr-attendance-pre-payroll-unfrozen'");
    expect(serverTodaySrc).toContain('/hr/attendance?view=exceptions');
    expect(serverTodaySrc).toContain('/hr/attendance?view=exceptions&focus=freeze');

    expect(extractAttendanceWorkbenchMonthFromHref('/hr/attendance?view=exceptions')).toBeNull();
    expect(
      extractAttendanceWorkbenchMonthFromHref('/hr/attendance?view=exceptions&month=2026-05'),
    ).toBe('2026-05');
    expect(
      extractAttendanceWorkbenchMonthFromHref(
        '/hr/attendance?view=exceptions&focus=freeze&month=2026-05',
      ),
    ).toBe('2026-05');
    expect(
      extractAttendanceWorkbenchMonthFromHref('https://evil.example/hr/attendance?month=2026-05'),
    ).toBeNull();
    expect(
      extractAttendanceWorkbenchMonthFromHref('/hr/attendance?view=exceptions&month=2026-99'),
    ).toBeNull();

    const projected = projectAttendanceWorkbenchTodayWatches([
      {
        id: 'hr-attendance-exceptions-pending',
        count: 6,
        severity: 'warn',
        href: '/hr/attendance?view=exceptions&month=2026-05',
      },
      {
        id: 'hr-attendance-pre-payroll-unfrozen',
        count: 3,
        severity: 'block',
        href: '/hr/attendance?view=exceptions&focus=freeze&month=2026-05',
      },
      {
        id: 'hr-leave-overlap-risk',
        count: 2,
        severity: 'warn',
      },
      {
        id: 'hr-attendance-exceptions-pending',
        count: 0,
        severity: 'warn',
      },
    ]);

    expect(projected).toHaveLength(2);
    expect(projected[0]).toMatchObject({
      id: 'hr-attendance-exceptions-pending',
      bucket: 'attention',
      severity: 'warn',
      count: 6,
      href: '/hr/attendance?view=exceptions&month=2026-05',
    });
    expect(projected[1]).toMatchObject({
      id: 'hr-attendance-pre-payroll-unfrozen',
      bucket: 'overdue',
      severity: 'critical',
      count: 3,
      href: '/hr/attendance?view=exceptions&focus=freeze&month=2026-05',
    });

    expect(actionFeedItemTitleKey('hr-attendance-exceptions-pending')).toBe(
      'hr.ops.feed.items.hr-attendance-exceptions-pending',
    );
    expect(actionFeedItemTitleKey('hr-attendance-pre-payroll-unfrozen')).toBe(
      'hr.ops.feed.items.hr-attendance-pre-payroll-unfrozen',
    );

    expect(resolveActionFeedNavigation(projected[0]!, { canOpenTeam: true })).toEqual({
      kind: 'in-app-section',
      section: 'attendance-workbench',
      focus: 'exceptions',
      month: '2026-05',
      buttonLabelKey: 'hr.ops.feed.actions.openAttendanceExceptions',
    });
    expect(resolveActionFeedNavigation(projected[1]!, { canOpenTeam: false })).toEqual({
      kind: 'in-app-section',
      section: 'attendance-workbench',
      focus: 'freeze',
      month: '2026-05',
      buttonLabelKey: 'hr.ops.feed.actions.openAttendanceFreeze',
    });

    // Non-blocking unfrozen watch maps to within_7d
    const nonBlockingUnfrozen = projectAttendanceWorkbenchTodayWatches([
      {
        id: 'hr-attendance-pre-payroll-unfrozen',
        count: 1,
        severity: 'warn',
      },
    ]);
    expect(nonBlockingUnfrozen[0]).toMatchObject({
      bucket: 'within_7d',
      severity: 'warn',
      href: '/hr/attendance?view=exceptions&focus=freeze',
    });

    const merged = mergeActionFeedWithJobPayWatches([], null, projected);
    expect(merged.items.map((i) => i.id)).toEqual([
      'hr-attendance-exceptions-pending',
      'hr-attendance-pre-payroll-unfrozen',
    ]);
    expect(merged.bucketCounts.total).toBe(9);
    expect(merged.bucketCounts.attention).toBe(6);
    expect(merged.bucketCounts.overdue).toBe(3);

    // Offline 0-RPC guard on loadHrTodayAttendanceWorkbenchWatches
    const todayList = vi.fn(async () => ({
      items: [
        {
          id: 'hr-attendance-exceptions-pending',
          count: 4,
          severity: 'warn' as const,
          href: '/hr/attendance?view=exceptions',
        },
      ],
    }));
    const client = { today: { list: todayList } } as unknown as LudyClient;

    expect(await loadHrTodayAttendanceWorkbenchWatches({ client, isOffline: true })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(todayList).not.toHaveBeenCalled();

    const online = await loadHrTodayAttendanceWorkbenchWatches({ client, isOffline: false });
    expect(online.ok).toBe(true);
    if (online.ok) {
      expect(online.value).toHaveLength(1);
      expect(online.value[0]?.id).toBe('hr-attendance-exceptions-pending');
    }
    expect(todayList).toHaveBeenCalledTimes(1);
  });
});

describe('Stage 45 S45-4: Hygiene, Zero Workspace Imports, minHeight: 48, #1210 Vy-Only & vi/en Parity', () => {
  const stage45NewFiles = [
    'src/screens/hr/i18n-attendance-workbench.ts',
    'src/screens/hr/attendance-workbench-model.ts',
    'src/screens/hr/attendance-workbench-actions.ts',
    'src/screens/hr/HrAttendanceExceptionsCard.tsx',
  ] as const;

  const stage45TouchedFiles = [
    ...stage45NewFiles,
    'src/i18n.ts',
    'src/screens/hr/hr-query-cache.ts',
    'src/screens/hr/ops-pulse-model.ts',
    'src/screens/hr/ops-pulse-actions.ts',
    'src/screens/hr/i18n-ops-pulse.ts',
    'src/screens/hr/HrTeamConsoleView.tsx',
    'src/screens/hr/HrOpsPulseSection.tsx',
    'src/screens/hr/HrOpsCommandView.tsx',
    'src/screens/hr/HrWorkspaceScreen.tsx',
  ] as const;

  const sharedPrimitiveUiScreens = [
    'src/screens/hr/HrAttendanceExceptionsCard.tsx',
    'src/screens/hr/HrOpsPulseSection.tsx',
    'src/screens/hr/HrOpsCommandView.tsx',
    'src/screens/hr/HrWorkspaceScreen.tsx',
  ] as const;

  it('enforces SPDX headers, zero forbidden workspace imports, zero em/en dashes, zero +07:00, and #1210 Vy-only compliance', () => {
    for (const rel of stage45TouchedFiles) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), rel).toBe(true);
      expect(src, rel).not.toMatch(/@ludy\/(?!client\b)/);
      expect(src, rel).not.toMatch(/[\u2014\u2013]/);
      expect(src, rel).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(src, rel).not.toMatch(/\bBuffer\b/);
      expect(src, rel).not.toMatch(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      );
      expect(src, rel).not.toMatch(
        /AsyncStorage|localStorage|sessionStorage|expo-secure-store|expo-file-system|WebView|Linking\.openURL/,
      );
      expect(src, rel).not.toMatch(
        /Hỏi Ly|Ask Ly|Hoi Ly|trợ lý Ly|tro ly Ly|Ly assistant|chatbot/i,
      );
    }

    // New Stage 45 source files must never hardcode +07:00
    for (const rel of stage45NewFiles) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src, `${rel} must not hardcode +07:00`).not.toContain('+07:00');
    }
  });

  it('uses shared minHeight: 48 primitives exclusively on Stage 45 UI screens (zero raw Pressable/Touchable*)', () => {
    const partsSrc = readFileSync(join(MOBILE_ROOT, 'src/ui/parts.tsx'), 'utf8');
    expect(partsSrc).toContain('minHeight: 48');

    for (const rel of sharedPrimitiveUiScreens) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src, `${rel} must use shared minHeight: 48 primitives`).not.toMatch(
        /<Pressable\b|<TouchableOpacity\b|<TouchableHighlight\b|<TouchableWithoutFeedback\b/,
      );
    }
  });

  it('maintains exact vi/en key and placeholder parity across Stage 45 i18n dictionaries', () => {
    for (const [name, dict] of [
      ['HR_ATTENDANCE_WORKBENCH_MESSAGES', HR_ATTENDANCE_WORKBENCH_MESSAGES],
      ['HR_OPS_PULSE_MESSAGES', HR_OPS_PULSE_MESSAGES],
    ] as const) {
      const viKeys = Object.keys(dict.vi).sort();
      const enKeys = Object.keys(dict.en).sort();
      expect(enKeys, name).toEqual(viKeys);
      for (const key of viKeys) {
        const viVal = (dict.vi as Record<string, string>)[key] ?? '';
        const enVal = (dict.en as Record<string, string>)[key] ?? '';
        expect(viVal.trim(), `${name}.vi.${key}`).not.toBe('');
        expect(enVal.trim(), `${name}.en.${key}`).not.toBe('');
        const viPh = viVal.match(/\{\w+\}/g)?.sort() ?? [];
        const enPh = enVal.match(/\{\w+\}/g)?.sort() ?? [];
        expect(enPh, `${name}.${key} placeholders`).toEqual(viPh);
        expect(viVal, `${name}.vi.${key}`).not.toMatch(/[\u2014\u2013]/);
        expect(enVal, `${name}.en.${key}`).not.toMatch(/[\u2014\u2013]/);
        expect(viVal, `${name}.vi.${key}`).not.toMatch(
          /Hỏi Ly|Ask Ly|Hoi Ly|trợ lý Ly|tro ly Ly|Ly assistant|chatbot/i,
        );
        expect(enVal, `${name}.en.${key}`).not.toMatch(
          /Hỏi Ly|Ask Ly|Hoi Ly|trợ lý Ly|tro ly Ly|Ly assistant|chatbot/i,
        );
      }
    }

    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');
    expect(tVi('hr.attendanceWorkbench.card.title')).toContain('chấm công');
    expect(tEn('hr.attendanceWorkbench.card.title')).toContain('Time & OT');
    expect(tVi('hr.ops.feed.items.hr-attendance-exceptions-pending')).toContain('chấm công');
    expect(tEn('hr.ops.feed.items.hr-attendance-exceptions-pending')).toContain('attendance');
    expect(tVi('hr.ops.feed.items.hr-attendance-pre-payroll-unfrozen')).toContain('Bảng công');
    expect(tEn('hr.ops.feed.items.hr-attendance-pre-payroll-unfrozen')).toContain('timesheet');
  });

  it('wires accurate watch scroll offset, team-switch mount retention, legalEntityId scoping, and background-safe watch invalidation', () => {
    const opsPulseSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrOpsPulseSection.tsx'),
      'utf8',
    );
    expect(opsPulseSrc).toContain('attendanceCardOffsetYRef');
    expect(opsPulseSrc).toContain('attendanceCardOffsetYRef.current = event.nativeEvent.layout.y');
    expect(opsPulseSrc).toContain('offset: Math.max(0, attendanceCardOffsetYRef.current)');
    expect(opsPulseSrc).not.toContain('scrollToEnd(');

    const teamSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrTeamConsoleView.tsx'),
      'utf8',
    );
    expect(teamSrc).toContain('hasManagedTeamInScope');
    expect(teamSrc).toContain('defaultLegalEntityId={selectedDepartmentLegalEntityId}');

    const cardSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrAttendanceExceptionsCard.tsx'),
      'utf8',
    );
    const decideBlock = cardSrc.slice(
      cardSrc.indexOf('const handleDecideItem'),
      cardSrc.indexOf('const handleBatchApproveClean'),
    );
    expect(decideBlock.indexOf('hrOpsTodayAttendanceWatchesScopeKey')).toBeGreaterThan(-1);
    expect(decideBlock.indexOf('hrOpsTodayAttendanceWatchesScopeKey')).toBeLessThan(
      decideBlock.indexOf('epochRef.current !== callEpoch'),
    );
    const batchBlock = cardSrc.slice(
      cardSrc.indexOf('const handleBatchApproveClean'),
      cardSrc.indexOf('const handleGenerateLyBrief'),
    );
    expect(batchBlock.indexOf('hrOpsTodayAttendanceWatchesScopeKey')).toBeGreaterThan(-1);
    expect(batchBlock.indexOf('hrOpsTodayAttendanceWatchesScopeKey')).toBeLessThan(
      batchBlock.indexOf('epochRef.current !== callEpoch'),
    );
  });
});
