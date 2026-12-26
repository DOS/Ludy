// SPDX-License-Identifier: AGPL-3.0-only
// Stage 45 S45-5 Part 2 (#12893, docs/plan/payroll.md Section 47): Mobile side of the cross-channel
// verification contract for the Exception-First Time, OT & Pre-Payroll Freeze Workbench.
// Pins shared Zod-validated 5-bucket contract & fixture parity across Mobile, Web, and Kernel,
// capability/role parity (admin, l1_manager, operational_delegate, branch_manager, viewer/staff),
// Global (ludy.so) Art. 107 / Art. 127 & timezone suppression, AI coworker Ly 4 deterministic
// llmCost: 0 checks + tainted/human-approval cues + accented/unaccented #1210 Vy-only guard,
// exact Vy watches & rollover &month=YYYY-MM deep-links pinned against modules/hr/src/today.ts
// and apps/app/src/lib/vy-hr-watches.ts, HR_OPS_PILLS invariance, offline 0-RPC guard, 5-trigger
// cache purge (['hr', 'attendance-workbench'], gcTime: 0), zero forbidden workspace imports in
// apps/mobile/src/**, minHeight: 48 touch targets, SPDX headers, zero em/en dashes, and vi/en parity.
import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator, type MessageKey } from '../src/i18n.ts';
import {
  batchApproveCleanAttendanceWorkbenchItems,
  decideHrAttendanceWorkbenchItem,
  loadHrAttendanceExceptionWorkbench,
  loadHrAttendanceWorkbenchAiStatus,
  requestHrAttendanceWorkbenchBrief,
} from '../src/screens/hr/attendance-workbench-actions.ts';
import {
  HR_ATTENDANCE_EXCEPTION_BUCKETS,
  HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS,
  HR_ATTENDANCE_WORKBENCH_CHECK_CODES,
  buildAttendanceWorkbenchBatchApproveCleanInput,
  buildAttendanceWorkbenchSingleDecisionInput,
  canRunWorkbenchBatchApprove,
  canTriageWorkbenchItemInline,
  countForWorkbenchBucket,
  currentMonthForPack,
  filterWorkbenchItems,
  formatWorkbenchClockTime,
  projectWorkbenchItemForPack,
  resolveFocusedWorkbenchMonth,
  selectCleanBatchWorkbenchItems,
  shouldBumpWorkbenchEpochForPurgeTrigger,
  shouldShowVnArt107CapInfo,
  workbenchAiModeMessageKey,
  workbenchBucketBadgeMessageKey,
  workbenchCheckMessageKey,
  workbenchPayrollStatusMessageKey,
  workbenchTimesheetStatusMessageKey,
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
  HR_ATTENDANCE_WORKBENCH_GC_TIME_MS,
  HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX,
  clearChildHrQueries,
  hrAttendanceWorkbenchAiStatusQueryKey,
  hrAttendanceWorkbenchBriefQueryKey,
  hrAttendanceWorkbenchReadQueryKey,
  purgeAttendanceWorkbenchQueriesForTrigger,
} from '../src/screens/hr/hr-query-cache.ts';
import { HR_ATTENDANCE_WORKBENCH_MESSAGES } from '../src/screens/hr/i18n-attendance-workbench.ts';
import { HR_OPS_PULSE_MESSAGES } from '../src/screens/hr/i18n-ops-pulse.ts';
import { loadHrTodayAttendanceWorkbenchWatches } from '../src/screens/hr/ops-pulse-actions.ts';
import {
  HR_ATTENDANCE_WORKBENCH_WATCH_IDS,
  HR_OPS_PILLS,
  actionFeedItemTitleKey,
  canOpenHrOpsSubTab,
  extractAttendanceWorkbenchMonthFromHref,
  mergeActionFeedWithJobPayWatches,
  projectAttendanceWorkbenchTodayWatches,
  resolveActionFeedNavigation,
} from '../src/screens/hr/ops-pulse-model.ts';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const MOBILE_SRC = join(REPO_ROOT, 'apps/mobile/src');

const VY_ONLY_FORBIDDEN =
  /hỏi\s+ly|hoi\s+ly|ask\s+ly|trợ\s+lý\s+ly|tro\s+ly\s+ly|trợ\s+lý|tro\s+ly|ly\s+assistant|\bassistant\b|chatbot|chat\s+drawer/i;
const EM_OR_EN_DASH = /[\u2013\u2014]/;
const VN_ART_107_127_TERMS =
  /Art\.\s*107|Điều\s*107|Art\.\s*127|Điều\s*127|12h|40h|200h|300h|12g|40g|200g|300g/i;

const STAGE_45_WATCHES = [
  {
    id: 'hr-attendance-exceptions-pending',
    titleKey: 'attendanceExceptionsPending',
    baseHref: '/hr/attendance?view=exceptions',
    rolloverHref: '/hr/attendance?view=exceptions&month=2026-05',
    expectedEmissionsInTodayTs: 2,
    expectedFocus: 'exceptions' as const,
    buttonLabelKey: 'hr.ops.feed.actions.openAttendanceExceptions' as const,
    expectedBucketOnWarn: 'attention' as const,
  },
  {
    id: 'hr-attendance-pre-payroll-unfrozen',
    titleKey: 'attendancePrePayrollUnfrozen',
    baseHref: '/hr/attendance?view=exceptions&focus=freeze',
    rolloverHref: '/hr/attendance?view=exceptions&focus=freeze&month=2026-05',
    expectedEmissionsInTodayTs: 1,
    expectedFocus: 'freeze' as const,
    buttonLabelKey: 'hr.ops.feed.actions.openAttendanceFreeze' as const,
    expectedBucketOnWarn: 'within_7d' as const,
  },
] as const;

const STAGE_45_MOBILE_NEW_FILES = [
  'screens/hr/HrAttendanceExceptionsCard.tsx',
  'screens/hr/attendance-workbench-model.ts',
  'screens/hr/attendance-workbench-actions.ts',
  'screens/hr/i18n-attendance-workbench.ts',
] as const;

const STAGE_45_MOBILE_ALL_FILES = [
  ...STAGE_45_MOBILE_NEW_FILES,
  'screens/hr/HrOpsCommandView.tsx',
  'screens/hr/HrOpsPulseSection.tsx',
  'screens/hr/HrTeamConsoleView.tsx',
  'screens/hr/HrWorkspaceScreen.tsx',
  'screens/hr/hr-query-cache.ts',
  'screens/hr/i18n-ops-pulse.ts',
  'screens/hr/ops-pulse-actions.ts',
  'screens/hr/ops-pulse-model.ts',
] as const;

// Canonical cross-channel fixture IDs aligned with apps/app/test/hr-stage45-cross-channel.test.tsx.
const LE_ID = '00000000-0000-7000-8000-000000004501';
const DEPT_OPS_ID = '00000000-0000-7000-8000-000000004502';
const LOC_HCM_ID = '00000000-0000-7000-8000-000000004503';
const EMP_1_ID = '00000000-0000-7000-8000-000000004511';
const EMP_2_ID = '00000000-0000-7000-8000-000000004512';
const EMP_3_ID = '00000000-0000-7000-8000-000000004513';
const EMP_4_ID = '00000000-0000-7000-8000-000000004514';
const EMP_5_ID = '00000000-0000-7000-8000-000000004515';
const EMP_SELF_ID = '00000000-0000-7000-8000-000000004516';
const MISSING_LOG_ID = '00000000-0000-7000-8000-000000004521';
const KIOSK_PUNCH_ID = '00000000-0000-7000-8000-000000004522';
const CORR_CLEAN_ID = '00000000-0000-7000-8000-000000004523';
const OT_CLEAN_ID = '00000000-0000-7000-8000-000000004524';
const OT_CAP_ID = '00000000-0000-7000-8000-000000004525';
const OT_SELF_ID = '00000000-0000-7000-8000-000000004526';
const DISPUTE_ID = '00000000-0000-7000-8000-000000004527';
const PERIOD_ID = '00000000-0000-7000-8000-000000004531';
const RUN_ID = '00000000-0000-7000-8000-000000004541';

function collectMobileSources(): Array<{ file: string; text: string }> {
  return readdirSync(MOBILE_SRC, { recursive: true, encoding: 'utf8' })
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => /\.tsx?$/.test(file))
    .map((file) => ({ file, text: readFileSync(join(MOBILE_SRC, file), 'utf8') }));
}

function extractPlaceholders(text: string): string[] {
  return [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)]
    .map((match) => match[1] ?? '')
    .sort();
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  const indexes: number[] = [];
  let pos = haystack.indexOf(needle);
  while (pos !== -1) {
    indexes.push(pos);
    pos = haystack.indexOf(needle, pos + needle.length);
  }
  return indexes;
}

function makeItem(
  overrides: Partial<HrAttendanceExceptionWorkbenchItem>,
): HrAttendanceExceptionWorkbenchItem {
  return {
    id: `attendance_correction:${CORR_CLEAN_ID}`,
    bucket: 'attendance_correction',
    sourceId: CORR_CLEAN_ID,
    employeeId: EMP_3_ID,
    employeeName: 'Le Thu Cuc',
    departmentId: DEPT_OPS_ID,
    departmentName: 'Operations',
    workLocationId: LOC_HCM_ID,
    workLocationName: 'HQ Office',
    workDate: '2026-06-12',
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
    cleanMatch: null,
    missingCheckoutCount: null,
    checkedInAt: '2026-06-12T01:30:00.000Z',
    checkedOutAt: '2026-06-12T10:30:00.000Z',
    createdAt: '2026-06-12T11:00:00.000Z',
    ...overrides,
  };
}

function makeCanonicalWorkbenchRead(
  overrides: Partial<HrAttendanceExceptionWorkbenchReadResult> = {},
): HrAttendanceExceptionWorkbenchReadResult {
  const items: HrAttendanceExceptionWorkbenchItem[] = overrides.items ?? [
    makeItem({
      id: `missing_checkout:log:${MISSING_LOG_ID}`,
      bucket: 'missing_checkout',
      sourceId: MISSING_LOG_ID,
      employeeId: EMP_1_ID,
      employeeName: 'Nguyen Van An',
      workDate: '2026-06-15',
      status: 'missing_checkout',
      canAct: true,
      isSelf: false,
      batchEligible: false,
      correctionKind: null,
      missingCheckoutCount: 1,
      checkedInAt: '2026-06-15T13:15:00.000Z',
      checkedOutAt: null,
    }),
    makeItem({
      id: `geofence_kiosk_anomaly:kiosk:${KIOSK_PUNCH_ID}`,
      bucket: 'geofence_kiosk_anomaly',
      sourceId: KIOSK_PUNCH_ID,
      employeeId: EMP_2_ID,
      employeeName: 'Tran Minh Binh',
      workDate: '2026-06-14',
      status: 'pending',
      canAct: true,
      isSelf: false,
      batchEligible: false,
      anomalyKind: 'kiosk_offline_pending',
      correctionKind: null,
      checkedInAt: '2026-06-14T13:00:00.000Z',
      checkedOutAt: null,
    }),
    makeItem({
      id: `attendance_correction:${CORR_CLEAN_ID}`,
      bucket: 'attendance_correction',
      sourceId: CORR_CLEAN_ID,
      employeeId: EMP_3_ID,
      employeeName: 'Le Thu Cuc',
      workDate: '2026-06-12',
      status: 'pending_l1',
      canAct: true,
      isSelf: false,
      batchEligible: true,
      correctionKind: 'missing_checkout',
    }),
    makeItem({
      id: `pending_overtime:${OT_CLEAN_ID}`,
      bucket: 'pending_overtime',
      sourceId: OT_CLEAN_ID,
      employeeId: EMP_4_ID,
      employeeName: 'Pham Gia Huy',
      workDate: '2026-06-11',
      status: 'pending_final',
      hours: '2.50',
      canAct: true,
      isSelf: false,
      batchEligible: true,
      correctionKind: null,
      dayType: 'weekday',
      isNight: false,
      creditToCompOff: false,
      cleanMatch: true,
      checkedInAt: null,
      checkedOutAt: null,
    }),
    makeItem({
      id: `pending_overtime:${OT_CAP_ID}`,
      bucket: 'pending_overtime',
      sourceId: OT_CAP_ID,
      employeeId: EMP_5_ID,
      employeeName: 'Vo Thanh Dat',
      workDate: '2026-06-10',
      status: 'pending_final',
      hours: '4.00',
      canAct: true,
      isSelf: false,
      batchEligible: false,
      capRisk: true,
      capNearRisk: false,
      capRiskDetail: {
        exceedsDailyCombined12h: true,
        exceedsMonthly40h: true,
        nearMonthly40h: true,
        exceedsAnnualCap: false,
        nearAnnualCap: true,
        dailyCombinedHours: '12.50',
        monthlyOtHours: '42.00',
        annualOtHours: '185.00',
        annualCapHours: 200,
        warningCodes: ['DAILY_COMBINED_12H_EXCEEDED', 'MONTHLY_40H_EXCEEDED'],
      },
      correctionKind: null,
      dayType: 'weekday',
      isNight: false,
      creditToCompOff: false,
      cleanMatch: false,
      checkedInAt: null,
      checkedOutAt: null,
    }),
    makeItem({
      id: `pending_overtime:${OT_SELF_ID}`,
      bucket: 'pending_overtime',
      sourceId: OT_SELF_ID,
      employeeId: EMP_SELF_ID,
      employeeName: 'Alex Morgan',
      workDate: '2026-06-09',
      status: 'pending_l1',
      hours: '1.50',
      canAct: false,
      isSelf: true,
      batchEligible: false,
      correctionKind: null,
      dayType: 'weekday',
      isNight: false,
      creditToCompOff: false,
      cleanMatch: true,
      checkedInAt: null,
      checkedOutAt: null,
    }),
    makeItem({
      id: `timesheet_dispute:${DISPUTE_ID}`,
      bucket: 'timesheet_dispute',
      sourceId: DISPUTE_ID,
      employeeId: EMP_1_ID,
      employeeName: 'Nguyen Van An',
      workDate: '2026-06-30',
      status: 'disputed',
      canAct: true,
      isSelf: false,
      batchEligible: false,
      correctionKind: null,
      missingCheckoutCount: 1,
      checkedInAt: null,
      checkedOutAt: null,
    }),
  ];

  return {
    legalEntityId: LE_ID,
    month: '2026-06',
    orgTimezone: 'Asia/Ho_Chi_Minh',
    localizationPack: 'vn',
    isGlobalPack: false,
    viewerCapability: 'admin',
    counts: {
      missing_checkout: 1,
      geofence_kiosk_anomaly: 1,
      attendance_correction: 1,
      pending_overtime: 3,
      timesheet_dispute: 1,
      total: items.length,
      cleanApprovableCount: items.filter((i) => i.batchEligible && i.canAct && !i.isSelf).length,
    },
    items,
    prePayrollReadiness: {
      blockerCount: 7,
      missingCheckoutCount: 1,
      geofenceKioskAnomalyCount: 1,
      pendingCorrectionCount: 1,
      pendingOvertimeCount: 3,
      disputedTimesheetCount: 1,
      unconfirmedTimesheetCount: 2,
      timesheetPeriodId: PERIOD_ID,
      timesheetStatus: 'published',
      timesheetLockedAt: null,
      payrollRunId: RUN_ID,
      payrollRunStatus: 'draft',
      canLockTimesheet: false,
    },
    ...overrides,
  };
}

function makeCanonicalBatchResult(): HrAttendanceExceptionWorkbenchBatchApproveCleanResult {
  return {
    legalEntityId: LE_ID,
    month: '2026-06',
    approvedCorrectionIds: [CORR_CLEAN_ID],
    approvedOvertimeIds: [OT_CLEAN_ID],
    skipped: [
      { kind: 'pending_overtime', id: OT_CAP_ID, reason: 'ot_cap_breach' },
      { kind: 'pending_overtime', id: OT_SELF_ID, reason: 'self_approval' },
    ],
  };
}

function makeCanonicalBriefResult(
  overrides: Partial<HrAttendanceExceptionWorkbenchBriefResult> = {},
): HrAttendanceExceptionWorkbenchBriefResult {
  return {
    legalEntityId: LE_ID,
    month: '2026-06',
    orgTimezone: 'Asia/Ho_Chi_Minh',
    viewerCapability: 'admin',
    localizationPack: 'vn',
    isGlobalPack: false,
    checks: [
      {
        code: 'attendance_missing_checkout_unclosed',
        severity: 'block',
        count: 1,
        llmCost: 0,
        aliases: ['E1'],
        summaryVi: '1 lượt thiếu giờ ra chưa đóng.',
        summaryEn: '1 unclosed missing check-out.',
      },
      {
        code: 'attendance_kiosk_geofence_anomaly_pending',
        severity: 'warn',
        count: 1,
        llmCost: 0,
        aliases: ['E2'],
        summaryVi: '1 chấm công kiosk ngoại tuyến chờ duyệt.',
        summaryEn: '1 pending offline kiosk punch.',
      },
      {
        code: 'attendance_ot_pending_or_cap_risk',
        severity: 'warn',
        count: 3,
        llmCost: 0,
        aliases: ['E4', 'E5'],
        summaryVi: '3 đơn OT chờ duyệt, trong đó có 1 cảnh báo trần giờ.',
        summaryEn: '3 pending overtime requests including 1 cap warning.',
      },
      {
        code: 'attendance_timesheet_dispute_blocking_payroll',
        severity: 'block',
        count: 1,
        llmCost: 0,
        aliases: ['E1'],
        summaryVi: '1 khiếu nại bảng công đang chặn khóa công.',
        summaryEn: '1 timesheet dispute blocking payroll freeze.',
      },
    ],
    summary: 'Deterministic summary: 7 blockers remain before freezing 2026-06.',
    highlights: ['E1 has 1 missing check-out and 1 open timesheet dispute.'],
    nextActions: ['Batch approve 2 clean items, then resolve remaining blockers.'],
    deterministicSummary: 'Deterministic summary: 7 blockers remain before freezing 2026-06.',
    llmCost: 0,
    aiMode: 'not_requested',
    ai: { ok: false, reason: 'not_requested' },
    generatedAt: '2026-06-15T12:00:00.000Z',
    tainted: true,
    humanApprovalRequired: true,
    ...overrides,
  };
}

const mobileSources = collectMobileSources();

describe('Stage 45 S45-5 Part 2: Mobile cross-channel verification (#12893)', () => {
  it('validates canonical 5-bucket fixture, pre-payroll readiness, and batch_approve_clean against kernel-contract Zod schemas', async () => {
    const stage45ContractUrl = pathToFileURL(
      join(REPO_ROOT, 'packages/kernel-contract/src/hr-stage45.ts'),
    ).href;
    const contract = (await import(stage45ContractUrl)) as {
      HR_ATTENDANCE_EXCEPTION_BUCKETS: readonly string[];
      HR_ATTENDANCE_WORKBENCH_CHECK_CODES: readonly string[];
      HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS: number;
      zHrAttendanceExceptionWorkbenchReadResult: { safeParse: (v: unknown) => { success: boolean } };
      zHrAttendanceExceptionWorkbenchBatchApproveCleanInput: {
        safeParse: (v: unknown) => { success: boolean };
      };
      zHrAttendanceExceptionWorkbenchBatchApproveCleanResult: {
        safeParse: (v: unknown) => { success: boolean };
      };
      zHrAttendanceExceptionWorkbenchBriefResult: {
        safeParse: (v: unknown) => { success: boolean };
      };
    };

    expect([...HR_ATTENDANCE_EXCEPTION_BUCKETS]).toEqual([
      ...contract.HR_ATTENDANCE_EXCEPTION_BUCKETS,
    ]);
    expect([...HR_ATTENDANCE_WORKBENCH_CHECK_CODES]).toEqual([
      ...contract.HR_ATTENDANCE_WORKBENCH_CHECK_CODES,
    ]);
    expect(HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS).toBe(
      contract.HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS,
    );

    const readPayload = makeCanonicalWorkbenchRead();
    const batchPayload = makeCanonicalBatchResult();
    const briefPayload = makeCanonicalBriefResult();

    expect(contract.zHrAttendanceExceptionWorkbenchReadResult.safeParse(readPayload).success).toBe(
      true,
    );
    expect(
      contract.zHrAttendanceExceptionWorkbenchBatchApproveCleanResult.safeParse(batchPayload)
        .success,
    ).toBe(true);
    expect(contract.zHrAttendanceExceptionWorkbenchBriefResult.safeParse(briefPayload).success).toBe(
      true,
    );

    // Every bucket filters identically and maps to non-empty localized badge copy.
    const tEn = createTranslator('en');
    const tVi = createTranslator('vi');
    expect(countForWorkbenchBucket(readPayload.counts, 'all')).toBe(7);
    for (const bucket of HR_ATTENDANCE_EXCEPTION_BUCKETS) {
      const subset = filterWorkbenchItems(readPayload.items, bucket);
      expect(subset.length, bucket).toBe(countForWorkbenchBucket(readPayload.counts, bucket));
      const badgeKey = workbenchBucketBadgeMessageKey(bucket);
      expect(tEn(badgeKey), `${bucket}:en`).not.toBe(badgeKey);
      expect(tVi(badgeKey), `${bucket}:vi`).not.toBe(badgeKey);
    }

    // Batch approval selects the exact same clean correction & OT IDs as Web.
    const builtBatch = buildAttendanceWorkbenchBatchApproveCleanInput({
      month: '2026-06',
      legalEntityId: LE_ID,
      items: readPayload.items,
      viewerCapability: 'admin',
    });
    expect(builtBatch.ok).toBe(true);
    if (!builtBatch.ok) return;
    expect(
      contract.zHrAttendanceExceptionWorkbenchBatchApproveCleanInput.safeParse(builtBatch.payload)
        .success,
    ).toBe(true);
    expect(builtBatch.payload).toEqual({
      month: '2026-06',
      legalEntityId: LE_ID,
      correctionIds: [CORR_CLEAN_ID],
      overtimeIds: [OT_CLEAN_ID],
    });

    // Online action wrapper returns approved + per-reason skipped counts cleanly.
    const batchSpy = vi.fn().mockResolvedValue(batchPayload);
    const readSpy = vi.fn().mockResolvedValue(readPayload);
    const fakeClient = {
      hr: {
        attendance: {
          exceptionWorkbench: {
            read: readSpy,
            batchApproveClean: batchSpy,
          },
        },
      },
    } as unknown as LudyClient;
    const loaded = await loadHrAttendanceExceptionWorkbench(
      { client: fakeClient, isOffline: false },
      { month: '2026-06', legalEntityId: LE_ID },
    );
    expect(loaded).toEqual({ ok: true, value: readPayload });

    const batchOutcome = await batchApproveCleanAttendanceWorkbenchItems(
      { client: fakeClient, isOffline: false },
      { month: '2026-06', legalEntityId: LE_ID, items: readPayload.items, viewerCapability: 'admin' },
    );
    expect(batchOutcome).toEqual({ ok: true, value: batchPayload });
    expect(batchSpy).toHaveBeenCalledWith({
      month: '2026-06',
      legalEntityId: LE_ID,
      correctionIds: [CORR_CLEAN_ID],
      overtimeIds: [OT_CLEAN_ID],
    });

    // Timesheet & payroll status enums resolve across en and vi.
    for (const status of [
      'not_published',
      'draft',
      'published',
      'locked',
    ] satisfies readonly HrAttendanceWorkbenchTimesheetStatus[]) {
      const k = workbenchTimesheetStatusMessageKey(status);
      expect(tEn(k)).not.toBe(k);
      expect(tVi(k)).not.toBe(k);
    }
    for (const status of [
      'none',
      'draft',
      'calculated',
      'approved',
      'paid',
      'closed',
    ] satisfies readonly HrAttendanceWorkbenchPayrollStatus[]) {
      const k = workbenchPayrollStatusMessageKey(status);
      expect(tEn(k)).not.toBe(k);
      expect(tVi(k)).not.toBe(k);
    }
  });

  it('enforces capability & role parity across admin, l1_manager, operational_delegate, branch_manager, and viewer/staff', async () => {
    const readPayload = makeCanonicalWorkbenchRead();
    const corrItem = readPayload.items.find((i) => i.sourceId === CORR_CLEAN_ID)!;
    const otCleanItem = readPayload.items.find((i) => i.sourceId === OT_CLEAN_ID)!;
    const otSelfItem = readPayload.items.find((i) => i.sourceId === OT_SELF_ID)!;
    const missingItem = readPayload.items.find((i) => i.sourceId === MISSING_LOG_ID)!;

    // 1. admin, l1_manager, operational_delegate can run batch approve clean; branch_manager CANNOT.
    for (const cap of ['admin', 'l1_manager', 'operational_delegate'] as const) {
      expect(canRunWorkbenchBatchApprove(cap), cap).toBe(true);
      const sel = selectCleanBatchWorkbenchItems(readPayload.items, cap);
      expect(sel.correctionIds, cap).toEqual([CORR_CLEAN_ID]);
      expect(sel.overtimeIds, cap).toEqual([OT_CLEAN_ID]);
    }
    expect(canRunWorkbenchBatchApprove('branch_manager')).toBe(false);
    expect(selectCleanBatchWorkbenchItems(readPayload.items, 'branch_manager')).toEqual({
      correctionIds: [],
      overtimeIds: [],
      totalEligibleCount: 0,
      submittableCount: 0,
      remainingAboveLimitCount: 0,
    });
    expect(
      buildAttendanceWorkbenchBatchApproveCleanInput({
        month: '2026-06',
        legalEntityId: LE_ID,
        items: readPayload.items,
        viewerCapability: 'branch_manager',
      }),
    ).toEqual({ ok: false, reason: 'forbidden' });

    // 2. Inline triage & self-approval gating match Web.
    expect(canTriageWorkbenchItemInline(corrItem)).toBe(true);
    expect(canTriageWorkbenchItemInline(otCleanItem)).toBe(true);
    expect(canTriageWorkbenchItemInline(otSelfItem)).toBe(false);
    expect(canTriageWorkbenchItemInline(missingItem)).toBe(false);
    expect(
      buildAttendanceWorkbenchSingleDecisionInput({ item: corrItem, decision: 'approve' }),
    ).toEqual({ ok: true, route: 'correction.approveL1', payload: { requestId: CORR_CLEAN_ID } });
    expect(
      buildAttendanceWorkbenchSingleDecisionInput({ item: otCleanItem, decision: 'approve' }),
    ).toEqual({ ok: true, route: 'overtime.approveFinal', payload: { requestId: OT_CLEAN_ID } });
    expect(
      buildAttendanceWorkbenchSingleDecisionInput({ item: otSelfItem, decision: 'approve' }),
    ).toEqual({ ok: false, reason: 'self-blocked' });
    expect(
      buildAttendanceWorkbenchSingleDecisionInput({ item: missingItem, decision: 'approve' }),
    ).toEqual({ ok: false, reason: 'not-actionable' });

    // 3. Mobile never executes timesheet publish/lock RPCs (reserved for Web admin freeze panel).
    const cardSrc = readFileSync(
      join(MOBILE_SRC, 'screens/hr/HrAttendanceExceptionsCard.tsx'),
      'utf8',
    );
    expect(cardSrc).not.toContain('timesheetPeriod.lock');
    expect(cardSrc).not.toContain('timesheetPeriod.publish');

    // 4. viewer / staff (member) denied Ops Pulse and 403 maps cleanly to 'forbidden'.
    expect(canOpenHrOpsSubTab('viewer')).toBe(false);
    expect(canOpenHrOpsSubTab('member')).toBe(false);
    expect(canOpenHrOpsSubTab('admin')).toBe(true);
    expect(canOpenHrOpsSubTab('owner')).toBe(true);

    const deniedClient = {
      hr: {
        attendance: {
          exceptionWorkbench: {
            read: vi.fn().mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 })),
          },
        },
      },
    } as unknown as LudyClient;
    const denied = await loadHrAttendanceExceptionWorkbench(
      { client: deniedClient, isOffline: false },
      { month: '2026-06' },
    );
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.reason).toBe('forbidden');
    }
  });

  it('suppresses VN Art. 107 / Art. 127 copy on Global (ludy.so) and resolves non-VN timezones without +07:00', () => {
    const vnRead = makeCanonicalWorkbenchRead({
      localizationPack: 'vn',
      isGlobalPack: false,
      orgTimezone: 'Asia/Ho_Chi_Minh',
    });
    const globalRead = makeCanonicalWorkbenchRead({
      localizationPack: 'global',
      isGlobalPack: true,
      orgTimezone: 'America/New_York',
    });

    expect(shouldShowVnArt107CapInfo(vnRead, 'vn')).toBe(true);
    expect(shouldShowVnArt107CapInfo(globalRead, 'vn')).toBe(false);
    expect(shouldShowVnArt107CapInfo(null, 'global')).toBe(false);

    // Defense-in-depth projection strips VN Art. 107 flags and breakdown on Global orgs.
    const capItem = vnRead.items.find((i) => i.sourceId === OT_CAP_ID)!;
    const projectedGlobal = projectWorkbenchItemForPack(capItem, true);
    expect(projectedGlobal.capRisk).toBe(false);
    expect(projectedGlobal.capNearRisk).toBe(false);
    expect(projectedGlobal.capRiskDetail).toBeNull();

    const projectedVn = projectWorkbenchItemForPack(capItem, false);
    expect(projectedVn.capRisk).toBe(true);
    expect(projectedVn.capRiskDetail?.annualCapHours).toBe(200);

    // Non-VN IANA timezone month/clock formatting across UTC rollover boundary without hardcoded +07:00.
    const rolloverInstant = new Date('2026-07-01T01:30:00.000Z');
    expect(currentMonthForPack('global', 'America/New_York', rolloverInstant)).toBe('2026-06');
    expect(currentMonthForPack('global', 'UTC', rolloverInstant)).toBe('2026-07');
    expect(currentMonthForPack('vn', 'Asia/Ho_Chi_Minh', rolloverInstant)).toBe('2026-07');
    expect(formatWorkbenchClockTime('2026-07-01T01:30:00.000Z', 'America/New_York', 'en')).toBe(
      '21:30',
    );
    expect(formatWorkbenchClockTime('2026-07-01T01:30:00.000Z', 'UTC', 'en')).toBe('01:30');

    // Global EN notice contains zero Art. 107 / Art. 127 statutory numeric cap wording.
    const tEn = createTranslator('en');
    const globalNoticeEn = tEn('hr.attendanceWorkbench.card.globalPackNotice', {
      tz: 'America/New_York',
    });
    expect(globalNoticeEn).toContain('America/New_York');
    expect(globalNoticeEn).not.toMatch(VN_ART_107_127_TERMS);

    // HrAttendanceExceptionsCard wires both shouldShowVnArt107CapInfo and projectWorkbenchItemForPack,
    // and new Stage 45 Mobile files never hardcode +07:00.
    const cardSrc = readFileSync(
      join(MOBILE_SRC, 'screens/hr/HrAttendanceExceptionsCard.tsx'),
      'utf8',
    );
    expect(cardSrc).toContain('shouldShowVnArt107CapInfo(data, localizationPack)');
    expect(cardSrc).toContain('projectWorkbenchItemForPack(item, isGlobal)');
    for (const rel of STAGE_45_MOBILE_NEW_FILES) {
      const src = readFileSync(join(MOBILE_SRC, rel), 'utf8');
      expect(src, `${rel} must not hardcode +07:00`).not.toContain('+07:00');
    }
  });

  it('verifies Ly 4 deterministic llmCost: 0 checks, tainted/human-approval cues, and strict #1210 Vy-only guard', async () => {
    const briefPayload = makeCanonicalBriefResult({
      aiMode: 'off',
      ai: { ok: false, reason: 'off' },
      llmCost: 0,
      tainted: true,
      humanApprovalRequired: true,
    });
    expect(briefPayload.checks.map((c) => c.code)).toEqual([
      ...HR_ATTENDANCE_WORKBENCH_CHECK_CODES,
    ]);
    expect(briefPayload.checks.every((c) => c.llmCost === 0)).toBe(true);
    expect(briefPayload.tainted).toBe(true);
    expect(briefPayload.humanApprovalRequired).toBe(true);

    const briefSpy = vi.fn().mockResolvedValue(briefPayload);
    const fakeClient = {
      hr: { attendance: { exceptionWorkbench: { brief: briefSpy } } },
    } as unknown as LudyClient;
    const checksRes = await requestHrAttendanceWorkbenchBrief(
      { client: fakeClient, isOffline: false },
      { month: '2026-06', legalEntityId: LE_ID, lang: 'en', checksOnly: true },
    );
    expect(checksRes).toEqual({ ok: true, value: briefPayload });
    expect(briefSpy).toHaveBeenCalledWith({
      month: '2026-06',
      legalEntityId: LE_ID,
      lang: 'en',
      checksOnly: true,
    });

    const tEn = createTranslator('en');
    const tVi = createTranslator('vi');
    for (const code of HR_ATTENDANCE_WORKBENCH_CHECK_CODES) {
      const key = workbenchCheckMessageKey(code);
      expect(tEn(key), `${code}:en`).not.toBe(key);
      expect(tVi(key), `${code}:vi`).not.toBe(key);
    }
    for (const mode of [
      'used',
      'off',
      'over_budget',
      'rate_limited',
      'refused',
      'unavailable',
      'not_requested',
    ] satisfies readonly HrAttendanceWorkbenchAiMode[]) {
      const key = workbenchAiModeMessageKey(mode);
      expect(tEn(key), `${mode}:en`).not.toBe(key);
      expect(tVi(key), `${mode}:vi`).not.toBe(key);
    }

    // Card renders deterministic checks automatically (checksOnly: true) and tainted + human-approval badges.
    const cardSrc = readFileSync(
      join(MOBILE_SRC, 'screens/hr/HrAttendanceExceptionsCard.tsx'),
      'utf8',
    );
    expect(cardSrc).toContain('checksOnly: true');
    expect(cardSrc).toContain('hr.attendanceWorkbench.ly.humanApprovalNote');
    expect(cardSrc).toContain('hr.attendanceWorkbench.ly.taintedBadge');

    // Accented + unaccented #1210 Vy-only guard across Mobile sources and dictionaries.
    for (const banned of [
      'Hỏi Ly',
      'Hoi Ly',
      'Ask Ly',
      'trợ lý',
      'tro ly',
      'assistant',
      'Chatbot',
      'chat drawer',
    ]) {
      expect(banned.normalize('NFC'), banned).toMatch(VY_ONLY_FORBIDDEN);
    }
    for (const rel of STAGE_45_MOBILE_ALL_FILES) {
      const text = readFileSync(join(MOBILE_SRC, rel), 'utf8');
      const nonComment = text.replace(/^\s*(?:\/\/|\*).*$/gm, '');
      expect(nonComment.normalize('NFC'), `#1210 in ${rel}`).not.toMatch(VY_ONLY_FORBIDDEN);
    }
  });

  it('pins exact Vy watch IDs & rollover &month=YYYY-MM deep-links across today.ts, Web, and Mobile while keeping HR_OPS_PILLS invariant', async () => {
    expect(HR_OPS_PILLS).toEqual(['pulse', 'payroll-close', 'recruiting']);
    expect(HR_ATTENDANCE_WORKBENCH_WATCH_IDS).toEqual(STAGE_45_WATCHES.map((w) => w.id));

    const todaySrc = readFileSync(join(REPO_ROOT, 'modules/hr/src/today.ts'), 'utf8');
    const webWatchesSrc = readFileSync(join(REPO_ROOT, 'apps/app/src/lib/vy-hr-watches.ts'), 'utf8');
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');

    for (const watch of STAGE_45_WATCHES) {
      // 1. Server today.ts emissions match exact watch ID, hrTitle key, and hrefs.
      const positions = findAllOccurrences(todaySrc, `id: '${watch.id}'`);
      expect(positions.length, `${watch.id} in today.ts`).toBe(watch.expectedEmissionsInTodayTs);
      for (const pos of positions) {
        const block = todaySrc.slice(Math.max(0, pos - 420), todaySrc.indexOf('});', pos));
        expect(block, watch.id).toContain(`hrTitle('${watch.titleKey}'`);
        expect(block, watch.id).toContain(watch.baseHref);
        expect(block, `${watch.id} rollover`).toContain('&month=');
      }

      // 2. Web vy-hr-watches.ts pins the exact same ID and base href.
      expect(webWatchesSrc, `web watch ${watch.id}`).toContain(`'${watch.id}': '${watch.baseHref}'`);

      // 3. Mobile projection preserves rollover href, bucket, severity, and fallback base href.
      const projected = projectAttendanceWorkbenchTodayWatches([
        { id: watch.id, app: 'hr', count: 3, severity: 'warn', href: watch.rolloverHref },
      ]);
      expect(projected).toHaveLength(1);
      expect(projected[0]).toMatchObject({
        id: watch.id,
        count: 3,
        severity: 'warn',
        bucket: watch.expectedBucketOnWarn,
        href: watch.rolloverHref,
      });

      const projectedFallback = projectAttendanceWorkbenchTodayWatches([
        { id: watch.id, app: 'hr', count: 2, severity: 'block' },
      ]);
      expect(projectedFallback[0]).toMatchObject({
        id: watch.id,
        severity: 'critical',
        href: watch.baseHref,
      });

      // 4. Deep-link navigation extracts validated rollover month and rejects invalid/hostile hrefs.
      expect(extractAttendanceWorkbenchMonthFromHref(watch.rolloverHref)).toBe('2026-05');
      expect(extractAttendanceWorkbenchMonthFromHref(watch.baseHref)).toBeNull();
      expect(extractAttendanceWorkbenchMonthFromHref(`${watch.baseHref}&month=2026-13`)).toBeNull();
      expect(
        extractAttendanceWorkbenchMonthFromHref('//evil.example/hr/attendance?month=2026-05'),
      ).toBeNull();
      expect(resolveFocusedWorkbenchMonth('2026-05')).toBe('2026-05');
      expect(resolveFocusedWorkbenchMonth('2026-13')).toBeNull();

      expect(
        resolveActionFeedNavigation({ id: watch.id, href: watch.rolloverHref }, { canOpenTeam: true }),
      ).toEqual({
        kind: 'in-app-section',
        section: 'attendance-workbench',
        focus: watch.expectedFocus,
        month: '2026-05',
        buttonLabelKey: watch.buttonLabelKey,
      });

      // 5. Title & CTA copy resolve cleanly in both vi and en.
      const titleKey = actionFeedItemTitleKey(watch.id);
      for (const key of [titleKey, watch.buttonLabelKey] as const) {
        const viText = tVi(key);
        const enText = tEn(key);
        expect(new Set([key, viText, enText]).size, key).toBe(3);
        expect(viText, `${key}:vi dash`).not.toMatch(EM_OR_EN_DASH);
        expect(enText, `${key}:en dash`).not.toMatch(EM_OR_EN_DASH);
        expect(viText.normalize('NFC'), `${key}:vi vy-only`).not.toMatch(VY_ONLY_FORBIDDEN);
        expect(enText.normalize('NFC'), `${key}:en vy-only`).not.toMatch(VY_ONLY_FORBIDDEN);
      }
    }

    // Online watch loader merges into Action Feed counts cleanly.
    const todayList = vi.fn().mockResolvedValue({
      items: [
        {
          id: 'hr-attendance-exceptions-pending',
          app: 'hr',
          count: 4,
          severity: 'warn',
          href: '/hr/attendance?view=exceptions&month=2026-05',
        },
        {
          id: 'hr-attendance-pre-payroll-unfrozen',
          app: 'hr',
          count: 2,
          severity: 'block',
          href: '/hr/attendance?view=exceptions&focus=freeze&month=2026-05',
        },
      ],
    });
    const loaded = await loadHrTodayAttendanceWorkbenchWatches({
      client: { today: { list: todayList } } as unknown as LudyClient,
      isOffline: false,
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const merged = mergeActionFeedWithJobPayWatches(
      [],
      { total: 1, overdue: 0, within_7d: 1, days_8_15: 0, days_16_30: 0, attention: 0 },
      loaded.value,
    );
    expect(merged.items.map((it) => it.id)).toEqual(STAGE_45_WATCHES.map((w) => w.id));
    expect(merged.bucketCounts.total).toBe(7);
    expect(merged.bucketCounts.attention).toBe(4);
    expect(merged.bucketCounts.overdue).toBe(2);

    // Ops Pulse & Team Console mount HrAttendanceExceptionsCard.
    const pulseSrc = readFileSync(join(MOBILE_SRC, 'screens/hr/HrOpsPulseSection.tsx'), 'utf8');
    const teamSrc = readFileSync(join(MOBILE_SRC, 'screens/hr/HrTeamConsoleView.tsx'), 'utf8');
    expect(pulseSrc).toContain('loadHrTodayAttendanceWorkbenchWatches');
    expect(pulseSrc).toContain('<HrAttendanceExceptionsCard');
    expect(teamSrc).toContain('<HrAttendanceExceptionsCard');
  });

  it('enforces offline 0-RPC guard, 5-trigger cache purge (gcTime: 0), and zero forbidden workspace imports in apps/mobile/src/**', async () => {
    // 1. Offline 0-RPC guard across all Stage 45 action wrappers and watch loader.
    const spies = {
      read: vi.fn(),
      aiStatus: vi.fn(),
      brief: vi.fn(),
      batchApproveClean: vi.fn(),
      corrApproveL1: vi.fn(),
      corrApproveFinal: vi.fn(),
      corrReject: vi.fn(),
      otApproveL1: vi.fn(),
      otApproveFinal: vi.fn(),
      otReject: vi.fn(),
      todayList: vi.fn(),
    };
    const offlineClient = {
      hr: {
        attendance: {
          exceptionWorkbench: {
            read: spies.read,
            aiStatus: spies.aiStatus,
            brief: spies.brief,
            batchApproveClean: spies.batchApproveClean,
          },
          corrections: {
            approveL1: spies.corrApproveL1,
            approveFinal: spies.corrApproveFinal,
            reject: spies.corrReject,
          },
        },
        overtimeRequests: {
          approveL1: spies.otApproveL1,
          approveFinal: spies.otApproveFinal,
          reject: spies.otReject,
        },
      },
      today: { list: spies.todayList },
    } as unknown as LudyClient;
    const deps = { client: offlineClient, isOffline: true };
    const cleanCorr = makeItem({ id: `attendance_correction:${CORR_CLEAN_ID}` });

    const outcomes = await Promise.all([
      loadHrAttendanceExceptionWorkbench(deps, { month: '2026-06' }),
      loadHrAttendanceWorkbenchAiStatus(deps, { month: '2026-06' }),
      requestHrAttendanceWorkbenchBrief(deps, { month: '2026-06', lang: 'en', checksOnly: true }),
      decideHrAttendanceWorkbenchItem(deps, { item: cleanCorr, decision: 'approve' }),
      batchApproveCleanAttendanceWorkbenchItems(deps, {
        month: '2026-06',
        items: [cleanCorr],
        viewerCapability: 'admin',
      }),
      loadHrTodayAttendanceWorkbenchWatches(deps),
    ]);
    for (const outcome of outcomes) {
      expect(outcome).toEqual({ ok: false, reason: 'offline' });
    }
    for (const [name, spy] of Object.entries(spies)) {
      expect(spy, `offline 0-RPC spy ${name}`).not.toHaveBeenCalled();
    }

    // 2. 5-trigger cache purge for HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX with gcTime: 0.
    expect(HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX).toEqual(['hr', 'attendance-workbench']);
    expect(HR_ATTENDANCE_WORKBENCH_GC_TIME_MS).toBe(0);
    expect(ATTENDANCE_WORKBENCH_CACHE_PURGE_TRIGGERS).toEqual([
      'lock',
      'tab-leave',
      'app-background',
      'org-switch',
      'session-inactive',
    ]);

    const serverUrl = 'https://app.ludy.vn';
    const orgSlug = 'demo-org';
    const userId = EMP_1_ID;

    for (const trigger of ATTENDANCE_WORKBENCH_CACHE_PURGE_TRIGGERS) {
      expect(shouldBumpWorkbenchEpochForPurgeTrigger(trigger), trigger).toBe(true);
      const qc = new QueryClient();
      const cancelSpy = vi.spyOn(qc, 'cancelQueries');
      const keys = [
        hrAttendanceWorkbenchReadQueryKey(serverUrl, orgSlug, userId, '2026-06'),
        hrAttendanceWorkbenchAiStatusQueryKey(serverUrl, orgSlug, userId, '2026-06'),
        hrAttendanceWorkbenchBriefQueryKey(serverUrl, orgSlug, userId, '2026-06'),
      ] as const;
      const unrelatedKey = ['other', 'keep', trigger] as const;

      for (const key of keys) {
        expect(key.slice(0, 2)).toEqual(['hr', 'attendance-workbench']);
        qc.setQueryData(key, { sensitive: true });
      }
      qc.setQueryData(unrelatedKey, { ok: true });

      expect(purgeAttendanceWorkbenchQueriesForTrigger(qc, trigger)).toBe(trigger);
      expect(cancelSpy).toHaveBeenCalledWith({ queryKey: HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX });
      for (const key of keys) {
        expect(qc.getQueryData(key), `${trigger}:${key.join('.')}`).toBeUndefined();
      }
      expect(qc.getQueryData(unrelatedKey), `${trigger}:unrelated`).toEqual({ ok: true });
    }

    const sharedQc = new QueryClient();
    const readKey = hrAttendanceWorkbenchReadQueryKey(serverUrl, orgSlug, userId, '2026-06');
    sharedQc.setQueryData(readKey, { sensitive: true });
    clearChildHrQueries(sharedQc, serverUrl, orgSlug, 'org-switch');
    expect(sharedQc.getQueryData(readKey)).toBeUndefined();

    // Workspace wires all 5 purge triggers and card enforces gcTime: 0.
    const workspaceSrc = readFileSync(join(MOBILE_SRC, 'screens/hr/HrWorkspaceScreen.tsx'), 'utf8');
    for (const trigger of ATTENDANCE_WORKBENCH_CACHE_PURGE_TRIGGERS) {
      expect(workspaceSrc, `workspace trigger ${trigger}`).toContain(
        `purgeAttendanceWorkbenchQueriesForTrigger(qc, '${trigger}')`,
      );
    }
    const cardSrc = readFileSync(
      join(MOBILE_SRC, 'screens/hr/HrAttendanceExceptionsCard.tsx'),
      'utf8',
    );
    expect(cardSrc).toContain('gcTime: HR_ATTENDANCE_WORKBENCH_GC_TIME_MS');

    // 3. Zero forbidden workspace imports across ALL of apps/mobile/src/**.
    expect(mobileSources.length).toBeGreaterThan(100);
    let clientImportCount = 0;
    for (const { file, text } of mobileSources) {
      const imported = [
        ...text.matchAll(/(?:from|import|require)\s*\(?\s*['"](@ludy\/[^'"]+)['"]/g),
      ].map((match) => match[1] ?? '');
      clientImportCount += imported.filter((name) => name === '@ludy/client').length;
      const forbidden = imported.filter((name) => name !== '@ludy/client');
      expect(forbidden, file).toEqual([]);
    }
    expect(clientImportCount).toBeGreaterThan(0);
  });

  it('locks minHeight: 48 touch targets, semantic tokens, SPDX headers, zero em/en dashes, and vi/en i18n parity', () => {
    const partsSrc = readFileSync(join(MOBILE_SRC, 'ui/parts.tsx'), 'utf8');
    expect(partsSrc).toContain('minHeight: 48');

    const cardSrc = readFileSync(
      join(MOBILE_SRC, 'screens/hr/HrAttendanceExceptionsCard.tsx'),
      'utf8',
    );
    expect(cardSrc).toContain('usePalette()');
    expect(cardSrc).not.toMatch(
      /<Pressable\b|<TouchableOpacity\b|<TouchableHighlight\b|<TouchableWithoutFeedback\b/,
    );
    const cardNonComment = cardSrc.replace(/^\s*(?:\/\/|\*).*$/gm, '');
    expect(cardNonComment).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    for (const rel of STAGE_45_MOBILE_ALL_FILES) {
      const src = readFileSync(join(MOBILE_SRC, rel), 'utf8');
      expect(src.split('\n')[0], `SPDX ${rel}`).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(src, `dash ${rel}`).not.toMatch(EM_OR_EN_DASH);
    }

    const dictionaries = [
      { name: 'HR_ATTENDANCE_WORKBENCH_MESSAGES', dict: HR_ATTENDANCE_WORKBENCH_MESSAGES },
      { name: 'HR_OPS_PULSE_MESSAGES', dict: HR_OPS_PULSE_MESSAGES },
    ] as const;

    for (const { name, dict } of dictionaries) {
      const viKeys = Object.keys(dict.vi).sort();
      const enKeys = Object.keys(dict.en).sort();
      expect(viKeys.length, name).toBeGreaterThan(0);
      expect(enKeys, `${name} key parity`).toEqual(viKeys);
      for (const key of viKeys) {
        const viText = (dict.vi as Record<string, string>)[key] ?? '';
        const enText = (dict.en as Record<string, string>)[key] ?? '';
        expect(viText.trim().length, `${name}.${key}:vi`).toBeGreaterThan(0);
        expect(enText.trim().length, `${name}.${key}:en`).toBeGreaterThan(0);
        expect(extractPlaceholders(enText), `${name}.${key} placeholders`).toEqual(
          extractPlaceholders(viText),
        );
        expect(viText, `${name}.${key}:vi dash`).not.toMatch(EM_OR_EN_DASH);
        expect(enText, `${name}.${key}:en dash`).not.toMatch(EM_OR_EN_DASH);
        expect(viText.normalize('NFC'), `${name}.${key}:vi vy-only`).not.toMatch(VY_ONLY_FORBIDDEN);
        expect(enText.normalize('NFC'), `${name}.${key}:en vy-only`).not.toMatch(VY_ONLY_FORBIDDEN);
      }
    }

    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');
    for (const sampleKey of [
      'hr.attendanceWorkbench.card.title',
      'hr.attendanceWorkbench.card.globalPackNotice',
      'hr.attendanceWorkbench.ly.humanApprovalNote',
      'hr.attendanceWorkbench.ly.taintedBadge',
      'hr.ops.feed.items.hr-attendance-exceptions-pending',
      'hr.ops.feed.items.hr-attendance-pre-payroll-unfrozen',
      'hr.ops.feed.actions.openAttendanceExceptions',
      'hr.ops.feed.actions.openAttendanceFreeze',
    ] satisfies readonly MessageKey[]) {
      expect(tVi(sampleKey), `${sampleKey}:vi`).not.toBe(sampleKey);
      expect(tEn(sampleKey), `${sampleKey}:en`).not.toBe(sampleKey);
    }
  });
});
