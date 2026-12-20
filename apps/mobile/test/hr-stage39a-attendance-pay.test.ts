// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Mobile Stage 39A Slice 4 (#10362): owner/admin biometric-gated Actual Branch
// Payroll Cost & Cross-Branch Floater summary, Chuyen can & per-worked-day payroll sync readiness,
// linked staff self-service progress card, unlinked/viewer zero-query guards, branch manager
// salary isolation, @ludy/kernel-contract Zod sync, i18n parity, and mobile hygiene.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import { HR_ATTENDANCE_PAY_MESSAGES } from '../src/screens/hr/i18n-attendance-pay.ts';
import {
  loadHrAttendancePayPreview,
  loadHrBranchPayrollCost,
  loadHrSelfAttendancePay,
} from '../src/screens/hr/payroll-close-actions.ts';
import {
  buildAttendancePayPreviewInput,
  buildBranchPayrollCostInput,
  buildSelfAttendancePayInput,
  canAccessPayrollClose,
  canQuerySelfAttendancePay,
  createPayrollCloseGate,
  deterministicCheckTone,
  evictStaleRunAttendancePayQueries,
  formatDeterministicCheckSummary,
  formatSignedPercentDelta,
  formatSignedVndDelta,
  HR_ATTENDANCE_PAY_QUERY_PREFIX,
  HR_BRANCH_PAYROLL_COST_QUERY_PREFIX,
  HR_PAYROLL_CLOSE_QUERY_PREFIX,
  HR_PAYROLL_VIETQR_QUERY_PREFIX,
  hrAttendancePayPreviewQueryKey,
  hrBranchPayrollCostQueryKey,
  hrSelfAttendancePayQueryKey,
  hrSelfAttendancePayScopeKey,
  isNonZeroDecimalString,
  isPositiveDecimalString,
  purgePayrollCloseQueries,
  resolveAttendancePayReadiness,
  resolveSelfAttendanceBonusTone,
  shouldShowBranchPayrollCostCard,
  shouldShowSelfAttendancePayCard,
  type HrAttendancePayDeterministicCheck,
  type HrAttendancePayPreviewResult,
  type HrBranchPayrollCostResult,
  type HrSelfAttendancePayResult,
} from '../src/screens/hr/payroll-close-model.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface HrStage39aContractExports {
  zHrBranchPayrollCostAsk: ContractSchema;
  zHrAttendancePayPreviewAsk: ContractSchema;
  zHrSelfAttendancePayAsk: ContractSchema;
}

interface PackageManifest {
  exports?: Record<string, string | { default?: string; import?: string }>;
  main?: string;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const RUN_ID = '00000000-0000-4000-8000-000000010362';
const LE_ID = '00000000-0000-4000-8000-000000010363';
const EMP_ID = '00000000-0000-4000-8000-000000010364';
const POLICY_ID = '00000000-0000-4000-8000-000000010365';
const ALLOWANCE_ID = '00000000-0000-4000-8000-000000010366';
const BRANCH_A_ID = '00000000-0000-4000-8000-000000010367';
const BRANCH_B_ID = '00000000-0000-4000-8000-000000010368';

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

async function loadContract(): Promise<HrStage39aContractExports> {
  return (await import(
    resolvePackageEntry('packages/kernel-contract')
  )) as unknown as HrStage39aContractExports;
}

function makeSampleBranchCost(overrides?: Partial<HrBranchPayrollCostResult>): HrBranchPayrollCostResult {
  return {
    legalEntityId: LE_ID,
    runId: RUN_ID,
    month: '2026-12',
    runStatus: 'draft',
    hasBranches: true,
    frozen: false,
    frozenAt: null,
    legacySnapshotMissing: false,
    computedAt: '2026-12-20T01:00:00.000Z',
    llmCost: 0,
    branches: [
      {
        workLocationId: BRANCH_A_ID,
        workLocationCode: 'Q1',
        workLocationName: 'Chi nhánh Quận 1',
        employeeCount: 12,
        grossVnd: '180000000',
        employerBhxhVnd: '26000000',
        employerBhytVnd: '4500000',
        employerBhtnVnd: '1500000',
        employerUnionVnd: '3000000',
        overtimeVnd: '5000000',
        attendanceBonusVnd: '6000000',
        perDayAllowanceVnd: '8400000',
        netVnd: '156000000',
        employerCostVnd: '215000000',
        floaterHoursLent: '16.5',
        floaterHoursBorrowed: '0',
        floaterCostLentVnd: '4125000',
        floaterCostBorrowedVnd: '0',
        netFloaterCostVnd: '-4125000',
        allocationMethod: 'hours_weighted',
        priorMonthEmployerCostVnd: '190000000',
        momDeltaVnd: '25000000',
        momDeltaPct: '13.16',
      },
    ],
    floaterTransfers: [
      {
        fromWorkLocationId: BRANCH_A_ID,
        fromWorkLocationCode: 'Q1',
        fromWorkLocationName: 'Chi nhánh Quận 1',
        toWorkLocationId: BRANCH_B_ID,
        toWorkLocationCode: 'Q3',
        toWorkLocationName: 'Chi nhánh Quận 3',
        floaterEmployeeCount: 2,
        hours: '16.5',
        costVnd: '4125000',
      },
    ],
    totals: {
      employeeCount: 12,
      grossVnd: '180000000',
      employerBhxhVnd: '26000000',
      employerBhytVnd: '4500000',
      employerBhtnVnd: '1500000',
      employerUnionVnd: '3000000',
      overtimeVnd: '5000000',
      attendanceBonusVnd: '6000000',
      perDayAllowanceVnd: '8400000',
      netVnd: '156000000',
      employerCostVnd: '215000000',
      floaterHoursLent: '16.5',
      floaterHoursBorrowed: '16.5',
      floaterCostLentVnd: '4125000',
      floaterCostBorrowedVnd: '4125000',
      runGrossVnd: '180000000',
      runNetVnd: '156000000',
      runEmployerCostVnd: '215000000',
      reconciliationDriftVnd: '0',
    },
    priorMonth: {
      month: '2026-11',
      runId: null,
      employerCostVnd: '190000000',
      momDeltaVnd: '25000000',
      momDeltaPct: '13.16',
    },
    deterministicChecks: [
      {
        code: 'branch_labor_cost_spike',
        severity: 'warn',
        count: 1,
        aliases: ['Q1'],
        summaryVi: 'Chi nhánh Q1 tăng chi phí quỹ lương 13,16% so với tháng trước.',
        summaryEn: 'Branch Q1 employer payroll cost increased 13.16% MoM.',
        llmCost: 0,
      },
    ],
    ...overrides,
  };
}

function makeSamplePreview(
  overrides?: Partial<HrAttendancePayPreviewResult>,
): HrAttendancePayPreviewResult {
  return {
    runId: RUN_ID,
    legalEntityId: LE_ID,
    month: '2026-12',
    runStatus: 'draft',
    standardWorkingDays: '26',
    llmCost: 0,
    rows: [],
    totals: {
      employeeCount: 12,
      qualifiedCount: 9,
      forfeitedCount: 3,
      nearMissCount: 2,
      manualOverrideCount: 1,
      mealPitCapExceededCount: 1,
      changedLineCount: 4,
      computedAttendanceBonusTotal: '4500000',
      currentAttendanceBonusTotal: '3000000',
      attendanceBonusDiffTotal: '1500000',
      computedPerDayAllowanceTotal: '8400000',
      computedPerDayTaxExemptTotal: '7300000',
      computedPerDayTaxableTotal: '1100000',
      currentPerDayAllowanceTotal: '7000000',
      perDayAllowanceDiffTotal: '1400000',
    },
    deterministicChecks: [
      {
        code: 'chuyen_can_near_miss',
        severity: 'warn',
        count: 2,
        aliases: ['NV01', 'NV02'],
        summaryVi: '2 nhân sự đang sát ngưỡng mất thưởng chuyên cần.',
        summaryEn: '2 employees are near the attendance bonus threshold.',
        llmCost: 0,
      },
    ],
    ...overrides,
  };
}

function makeSampleSelfAttendancePay(
  overrides?: Partial<HrSelfAttendancePayResult>,
): HrSelfAttendancePayResult {
  return {
    month: '2026-12',
    asOfDate: '2026-12-20',
    employeeId: EMP_ID,
    legalEntityId: LE_ID,
    metrics: {
      standardDays: '26',
      workedDays: '16.5',
      paidLeaveDays: '0',
      unpaidLeaveDays: '0',
      lateCount: 1,
      earlyLeaveCount: 0,
      missingCheckoutCount: 0,
    },
    attendanceBonus: {
      policyId: POLICY_ID,
      policyName: 'Chuyên cần khối cửa hàng',
      policyScope: 'branch',
      bonusAmount: '500000',
      thresholds: {
        maxLateCount: 2,
        maxEarlyLeaveCount: 1,
        maxUnpaidLeaveDays: '1',
        minWorkedDays: '24',
        allowMissingCheckout: false,
      },
      qualified: false,
      nearMiss: true,
      nearMissReason: 'late_count_exceeded',
      failedReasons: ['late_count_exceeded'],
      awardedAmount: '0',
      forfeitedAmount: '500000',
      remainingMargins: {
        lateRemaining: -1,
        earlyLeaveRemaining: 1,
        unpaidLeaveDaysRemaining: '1',
        workedDaysShortfall: '0',
        missingCheckoutAllowed: false,
      },
    },
    perWorkedDayAllowances: [
      {
        allowanceId: ALLOWANCE_ID,
        code: 'MEAL',
        label: 'Phụ cấp ăn trưa',
        dailyRate: '40000',
        prorateCapDays: '26',
        effectiveDays: '16.5',
        capped: false,
        accruedAmount: '660000',
        taxExemptAmount: '660000',
        taxableAmount: '0',
        capLimit: '730000',
        capExceeded: false,
      },
    ],
    perWorkedDayTotals: {
      accruedTotal: '660000',
      taxExemptTotal: '660000',
      taxableTotal: '0',
      mealCapMonthlyLimit: '730000',
      mealAccruedAmount: '660000',
      mealTaxExemptUsed: '660000',
      mealCapRemaining: '70000',
      mealCapExceeded: false,
    },
    ...overrides,
  };
}

describe('Mobile HR Stage 39A Slice 4: Attendance Pay & Branch Payroll Cost (#10362)', () => {
  describe('owner/admin payroll-close gate & cache purge', () => {
    it('enforces owner/admin role gating and blocks RPC calls when biometric gate is locked or role is forbidden', async () => {
      expect(canAccessPayrollClose('owner')).toBe(true);
      expect(canAccessPayrollClose('admin')).toBe(true);
      expect(canAccessPayrollClose('member')).toBe(false);
      expect(canAccessPayrollClose('viewer')).toBe(false);

      const branchCostGet = vi.fn().mockResolvedValue(makeSampleBranchCost());
      const attendancePreview = vi.fn().mockResolvedValue(makeSamplePreview());
      const client = {
        hr: {
          payroll: {
            branchCost: { get: branchCostGet },
            attendancePay: { preview: attendancePreview },
          },
        },
      } as unknown as LudyClient;

      // Locked gate -> zero RPC calls
      const lockedDeps = { client, isGateUnlocked: () => false };
      expect(await loadHrBranchPayrollCost(lockedDeps, { month: '2026-12' }, 'owner')).toEqual({
        ok: false,
        reason: 'biometric-locked',
      });
      expect(await loadHrAttendancePayPreview(lockedDeps, RUN_ID, 'admin')).toEqual({
        ok: false,
        reason: 'biometric-locked',
      });

      // Non-owner/admin roles -> fail-closed forbidden even if gate unlocked
      const unlockedDeps = { client, isGateUnlocked: () => true };
      expect(await loadHrBranchPayrollCost(unlockedDeps, { month: '2026-12' }, 'member')).toEqual({
        ok: false,
        reason: 'forbidden',
      });
      expect(await loadHrBranchPayrollCost(unlockedDeps, { month: '2026-12' }, 'viewer')).toEqual({
        ok: false,
        reason: 'forbidden',
      });
      expect(await loadHrAttendancePayPreview(unlockedDeps, RUN_ID, 'member')).toEqual({
        ok: false,
        reason: 'forbidden',
      });
      expect(await loadHrAttendancePayPreview(unlockedDeps, RUN_ID, 'viewer')).toEqual({
        ok: false,
        reason: 'forbidden',
      });
      expect(branchCostGet).not.toHaveBeenCalled();
      expect(attendancePreview).not.toHaveBeenCalled();

      // Unlocked owner -> calls exact camelCase oRPC endpoints
      const costRes = await loadHrBranchPayrollCost(
        unlockedDeps,
        { runId: RUN_ID, month: '2026-12', legalEntityId: LE_ID, lang: 'vi' },
        'owner',
      );
      expect(costRes.ok).toBe(true);
      expect(branchCostGet).toHaveBeenCalledWith({
        runId: RUN_ID,
        month: '2026-12',
        legalEntityId: LE_ID,
        lang: 'vi',
      });

      const previewRes = await loadHrAttendancePayPreview(unlockedDeps, RUN_ID, 'admin');
      expect(previewRes.ok).toBe(true);
      expect(attendancePreview).toHaveBeenCalledWith({ runId: RUN_ID });
    });

    it('cancels and purges branch-payroll-cost and attendance-pay caches immediately on lock, background, tab-leave, and org-switch', async () => {
      const qc = new QueryClient();
      const cancelSpy = vi.spyOn(qc, 'cancelQueries');
      const removeSpy = vi.spyOn(qc, 'removeQueries');

      const branchKey = hrBranchPayrollCostQueryKey(
        'https://ludy.test',
        'acme',
        'u1',
        RUN_ID,
        '2026-12',
        LE_ID,
        'vi',
      );
      const branchKeyEn = hrBranchPayrollCostQueryKey(
        'https://ludy.test',
        'acme',
        'u1',
        RUN_ID,
        '2026-12',
        LE_ID,
        'en',
      );
      expect(branchKey).not.toEqual(branchKeyEn);
      const previewKey = hrAttendancePayPreviewQueryKey('https://ludy.test', 'acme', 'u1', RUN_ID);

      const seedSensitiveCaches = () => {
        qc.setQueryData(branchKey, makeSampleBranchCost());
        qc.setQueryData(previewKey, makeSamplePreview());
      };

      const gate = createPayrollCloseGate({
        authenticate: vi.fn().mockResolvedValue(true),
        level: vi.fn().mockResolvedValue('biometric'),
        purgeQueries: () => purgePayrollCloseQueries(qc),
        isScopeActive: () => true,
      });

      await gate.unlock('scope-1', 'Unlock');
      seedSensitiveCaches();
      expect(qc.getQueryData(branchKey)).toBeDefined();
      expect(qc.getQueryData(previewKey)).toBeDefined();

      // Lock via user-hide
      gate.lock('user-hide');
      expect(cancelSpy).toHaveBeenCalledWith({ queryKey: HR_PAYROLL_CLOSE_QUERY_PREFIX });
      expect(cancelSpy).toHaveBeenCalledWith({ queryKey: HR_PAYROLL_VIETQR_QUERY_PREFIX });
      expect(cancelSpy).toHaveBeenCalledWith({ queryKey: HR_BRANCH_PAYROLL_COST_QUERY_PREFIX });
      expect(cancelSpy).toHaveBeenCalledWith({ queryKey: HR_ATTENDANCE_PAY_QUERY_PREFIX });
      expect(removeSpy).toHaveBeenCalledWith({ queryKey: HR_BRANCH_PAYROLL_COST_QUERY_PREFIX });
      expect(removeSpy).toHaveBeenCalledWith({ queryKey: HR_ATTENDANCE_PAY_QUERY_PREFIX });
      expect(qc.getQueryData(branchKey)).toBeUndefined();
      expect(qc.getQueryData(previewKey)).toBeUndefined();

      // App background
      await gate.unlock('scope-1', 'Unlock');
      seedSensitiveCaches();
      gate.syncContext({
        scopeKey: 'scope-1',
        isActiveTab: true,
        isAppActive: false,
        isBackgrounded: true,
        isSessionActive: true,
      });
      expect(gate.snapshot().lockReason).toBe('app-background');
      expect(qc.getQueryData(branchKey)).toBeUndefined();
      expect(qc.getQueryData(previewKey)).toBeUndefined();

      // Org switch
      await gate.unlock('scope-1', 'Unlock');
      seedSensitiveCaches();
      gate.syncContext({
        scopeKey: 'scope-2',
        isActiveTab: true,
        isAppActive: true,
        isBackgrounded: false,
        isSessionActive: true,
      });
      expect(gate.snapshot().lockReason).toBe('org-switch');
      expect(qc.getQueryData(branchKey)).toBeUndefined();
      expect(qc.getQueryData(previewKey)).toBeUndefined();

      // Run switch evicts stale run caches WITHOUT aborting or deleting the newly selected run's caches
      const otherRunId = '00000000-0000-4000-8000-000000000999';
      const nextBranchKey = hrBranchPayrollCostQueryKey(
        'https://ludy.test',
        'acme',
        'u1',
        otherRunId,
        '2026-11',
        LE_ID,
        'vi',
      );
      const nextPreviewKey = hrAttendancePayPreviewQueryKey(
        'https://ludy.test',
        'acme',
        'u1',
        otherRunId,
      );
      qc.setQueryData(branchKey, makeSampleBranchCost());
      qc.setQueryData(previewKey, makeSamplePreview());
      qc.setQueryData(nextBranchKey, makeSampleBranchCost({ runId: otherRunId, month: '2026-11' }));
      qc.setQueryData(nextPreviewKey, makeSamplePreview({ runId: otherRunId, month: '2026-11' }));

      evictStaleRunAttendancePayQueries(qc, otherRunId);
      expect(qc.getQueryData(branchKey)).toBeUndefined();
      expect(qc.getQueryData(previewKey)).toBeUndefined();
      expect(qc.getQueryData(nextBranchKey)).toBeDefined();
      expect(qc.getQueryData(nextPreviewKey)).toBeDefined();
    });
  });

  describe('0-branch hidden state, decimal-string formatting, and deterministic Ly checks', () => {
    it('automatically hides Actual Branch Payroll Cost card when hasBranches is false or runId is null', () => {
      expect(shouldShowBranchPayrollCostCard(null)).toBe(false);
      expect(shouldShowBranchPayrollCostCard(undefined)).toBe(false);
      expect(
        shouldShowBranchPayrollCostCard(
          makeSampleBranchCost({ hasBranches: false, branches: [], floaterTransfers: [] }),
        ),
      ).toBe(false);
      expect(
        shouldShowBranchPayrollCostCard(
          makeSampleBranchCost({ hasBranches: true, runId: null, branches: [] }),
        ),
      ).toBe(false);
      expect(shouldShowBranchPayrollCostCard(makeSampleBranchCost({ hasBranches: true }))).toBe(
        true,
      );
    });

    it('formats signed VND and percentage deltas via decimal strings with zero JS float drift', () => {
      expect(formatSignedPercentDelta(null, 'vi')).toBeNull();
      expect(formatSignedPercentDelta('', 'vi')).toBeNull();
      expect(formatSignedPercentDelta('NaN', 'vi')).toBeNull();
      expect(formatSignedPercentDelta('abc', 'en')).toBeNull();
      expect(formatSignedPercentDelta('0', 'vi')).toBe('0%');
      expect(formatSignedPercentDelta('-0.00', 'en')).toBe('0%');
      expect(formatSignedPercentDelta('13.16', 'vi')).toBe('+13,16%');
      expect(formatSignedPercentDelta('13.16', 'en')).toBe('+13.16%');
      expect(formatSignedPercentDelta('-8.50', 'vi')).toBe('-8,5%');
      expect(formatSignedPercentDelta('+125.75', 'en')).toBe('+125.75%');
      expect(formatSignedVndDelta('900719925474099312', 'vi')).toBe('+900.719.925.474.099.312 ₫');
      expect(formatSignedVndDelta('+250000', 'vi')).toBe('+250.000 ₫');
      expect(formatSignedVndDelta('NaN', 'vi')).toBe('0 ₫');
      expect(isPositiveDecimalString('0.5')).toBe(true);
      expect(isPositiveDecimalString('0')).toBe(false);
      expect(isPositiveDecimalString('-1')).toBe(false);
      expect(isNonZeroDecimalString('-4125000')).toBe(true);
      expect(isNonZeroDecimalString('0.00')).toBe(false);
    });

    it('computes Chuyen can sync readiness and renders deterministic zero-LLM Ly checks with AI-off parity', () => {
      const pendingSync = resolveAttendancePayReadiness(makeSamplePreview());
      expect(pendingSync.status).toBe('pending_sync');
      expect(pendingSync.isDraftRun).toBe(true);
      expect(pendingSync.tone).toBe('warn');
      expect(pendingSync.nearMissCount).toBe(2);
      expect(pendingSync.changedLineCount).toBe(4);
      expect(pendingSync.checks[0]?.llmCost).toBe(0);

      // Non-draft runs (approved/paid/closed) must NOT show pending_sync CTA even if live logs drifted
      const approvedDrift = resolveAttendancePayReadiness(
        makeSamplePreview({
          runStatus: 'approved',
          totals: {
            ...makeSamplePreview().totals,
            changedLineCount: 3,
            nearMissCount: 0,
            mealPitCapExceededCount: 0,
          },
          deterministicChecks: [],
        }),
      );
      expect(approvedDrift.isDraftRun).toBe(false);
      expect(approvedDrift.status).toBe('synced');
      expect(approvedDrift.tone).toBe('success');

      const attentionOnly = resolveAttendancePayReadiness(
        makeSamplePreview({
          totals: { ...makeSamplePreview().totals, changedLineCount: 0, nearMissCount: 1 },
        }),
      );
      expect(attentionOnly.status).toBe('attention');
      expect(attentionOnly.tone).toBe('warn');

      const syncedClean = resolveAttendancePayReadiness(
        makeSamplePreview({
          totals: {
            ...makeSamplePreview().totals,
            changedLineCount: 0,
            nearMissCount: 0,
            mealPitCapExceededCount: 0,
          },
          deterministicChecks: [],
        }),
      );
      expect(syncedClean.status).toBe('synced');
      expect(syncedClean.tone).toBe('success');

      const check: HrAttendancePayDeterministicCheck = {
        code: 'meal_pit_cap_exceeded',
        severity: 'critical',
        count: 1,
        aliases: ['NV03'],
        summaryVi: '1 nhân sự vượt trần miễn thuế tiền ăn ca.',
        summaryEn: '1 employee exceeded the meal allowance PIT-exempt cap.',
        llmCost: 0,
      };
      expect(deterministicCheckTone(check.severity)).toBe('danger');
      expect(formatDeterministicCheckSummary(check, 'vi')).toBe(check.summaryVi);
      expect(formatDeterministicCheckSummary(check, 'en')).toBe(check.summaryEn);
    });
  });

  describe('linked staff self-service card & unlinked/viewer zero-query guards', () => {
    it('enables self attendance-pay queries only for linked STAFF_ROLES and blocks viewers and unlinked staff', async () => {
      expect(
        canQuerySelfAttendancePay({
          role: 'member',
          employeeLinked: true,
          isReadOnly: false,
          isActive: true,
        }),
      ).toBe(true);
      expect(
        canQuerySelfAttendancePay({
          role: 'owner',
          employeeLinked: true,
          isReadOnly: false,
          isActive: true,
        }),
      ).toBe(true);
      expect(
        canQuerySelfAttendancePay({
          role: 'viewer',
          employeeLinked: true,
          isReadOnly: false,
          isActive: true,
        }),
      ).toBe(false);
      expect(
        canQuerySelfAttendancePay({
          role: 'member',
          employeeLinked: false,
          isReadOnly: false,
          isActive: true,
        }),
      ).toBe(false);
      expect(
        canQuerySelfAttendancePay({
          role: 'member',
          employeeLinked: true,
          isReadOnly: true,
          isActive: true,
        }),
      ).toBe(false);

      const selfGet = vi.fn().mockResolvedValue(makeSampleSelfAttendancePay());
      const client = {
        hr: {
          self: {
            attendancePay: { get: selfGet },
          },
        },
      } as unknown as LudyClient;

      // Viewer fails closed with zero RPC calls
      expect(await loadHrSelfAttendancePay({ client }, { month: '2026-12' }, 'viewer')).toEqual({
        ok: false,
        reason: 'forbidden',
      });
      expect(selfGet).not.toHaveBeenCalled();

      // Linked member calls exact camelCase oRPC endpoint
      const okRes = await loadHrSelfAttendancePay({ client }, { month: '2026-12' }, 'member');
      expect(okRes.ok).toBe(true);
      expect(selfGet).toHaveBeenCalledWith({ month: '2026-12' });

      // Unlinked server error maps cleanly to not-linked without signing user out
      const onKernelError = vi.fn();
      const unlinkedClient = {
        hr: {
          self: {
            attendancePay: {
              get: vi.fn().mockRejectedValue({ code: 'HR_SELF_NOT_LINKED', status: 403 }),
            },
          },
        },
      } as unknown as LudyClient;
      const unlinkedOutcome = await loadHrSelfAttendancePay(
        { client: unlinkedClient, onKernelError },
        { month: '2026-12' },
        'member',
      );
      expect(unlinkedOutcome).toMatchObject({ ok: false, reason: 'not-linked' });
      expect(onKernelError).not.toHaveBeenCalled();
    });

    it('cleanly hides self-service card when no active policy or per-worked-day allowance applies', () => {
      const emptySelf = makeSampleSelfAttendancePay({
        attendanceBonus: null,
        perWorkedDayAllowances: [],
      });
      expect(shouldShowSelfAttendancePayCard(null)).toBe(false);
      expect(shouldShowSelfAttendancePayCard(emptySelf)).toBe(false);
      expect(shouldShowSelfAttendancePayCard(makeSampleSelfAttendancePay())).toBe(true);
      expect(
        shouldShowSelfAttendancePayCard(makeSampleSelfAttendancePay({ attendanceBonus: null })),
      ).toBe(true);
      expect(
        shouldShowSelfAttendancePayCard(
          makeSampleSelfAttendancePay({ perWorkedDayAllowances: [] }),
        ),
      ).toBe(true);

      const baseBonus = makeSampleSelfAttendancePay().attendanceBonus!;
      expect(resolveSelfAttendanceBonusTone({ ...baseBonus, qualified: true, nearMiss: false })).toBe(
        'success',
      );
      expect(
        resolveSelfAttendanceBonusTone({ ...baseBonus, qualified: false, nearMiss: true }),
      ).toBe('warn');
      expect(
        resolveSelfAttendanceBonusTone({ ...baseBonus, qualified: false, nearMiss: false }),
      ).toBe('danger');

      expect(hrSelfAttendancePayScopeKey('https://ludy.test', 'acme')).toEqual([
        'hr',
        'self-attendance-pay',
        'https://ludy.test',
        'acme',
      ]);
      expect(hrSelfAttendancePayQueryKey('https://ludy.test', 'acme', 'u1', '2026-12')).toEqual([
        'hr',
        'self-attendance-pay',
        'https://ludy.test',
        'acme',
        'u1',
        '2026-12',
      ]);
    });
  });

  describe('strict branch manager salary isolation', () => {
    it('ensures HrTeamConsoleView never queries branch payroll cost or attendance pay and never renders VND payroll totals', () => {
      const teamViewSrc = readFileSync(
        join(MOBILE_ROOT, 'src/screens/hr/HrTeamConsoleView.tsx'),
        'utf8',
      );
      expect(teamViewSrc).not.toMatch(/hr\.payroll\.branchCost|branch_cost/i);
      expect(teamViewSrc).not.toMatch(/hr\.payroll\.attendancePay|attendance_pay/i);
      expect(teamViewSrc).not.toMatch(
        /loadHrBranchPayrollCost|loadHrAttendancePayPreview|HrBranchPayrollCostCard/,
      );
      expect(teamViewSrc).not.toMatch(
        /HR_BRANCH_PAYROLL_COST_QUERY_PREFIX|HR_ATTENDANCE_PAY_QUERY_PREFIX/,
      );
      expect(teamViewSrc).not.toMatch(
        /employerCostVnd|attendanceBonusVnd|perDayAllowanceVnd|netFloaterCostVnd/,
      );
    });
  });

  describe('@ludy/kernel-contract Zod sync', () => {
    it('validates all built Stage 39A RPC inputs directly against @ludy/kernel-contract Zod schemas', async () => {
      const contract = await loadContract();

      const branchInput = buildBranchPayrollCostInput({
        runId: RUN_ID,
        month: '2026-12',
        legalEntityId: LE_ID,
        lang: 'vi',
      });
      expect(branchInput.ok).toBe(true);
      if (branchInput.ok) {
        expect(contract.zHrBranchPayrollCostAsk.safeParse(branchInput.payload).success).toBe(true);
      }
      const branchMinimal = buildBranchPayrollCostInput({ lang: 'en' });
      expect(branchMinimal.ok).toBe(true);
      if (branchMinimal.ok) {
        expect(contract.zHrBranchPayrollCostAsk.safeParse(branchMinimal.payload).success).toBe(
          true,
        );
      }
      expect(buildBranchPayrollCostInput({ month: '2026-13' })).toEqual({
        ok: false,
        reason: 'invalid-month',
      });

      const previewInput = buildAttendancePayPreviewInput(RUN_ID);
      expect(previewInput.ok).toBe(true);
      if (previewInput.ok) {
        expect(contract.zHrAttendancePayPreviewAsk.safeParse(previewInput.payload).success).toBe(
          true,
        );
      }
      expect(buildAttendancePayPreviewInput('   ')).toEqual({
        ok: false,
        reason: 'invalid-run-id',
      });

      const selfInputWithMonth = buildSelfAttendancePayInput({ month: '2026-12' });
      expect(selfInputWithMonth.ok).toBe(true);
      if (selfInputWithMonth.ok) {
        expect(
          contract.zHrSelfAttendancePayAsk.safeParse(selfInputWithMonth.payload).success,
        ).toBe(true);
      }
      const selfInputDefault = buildSelfAttendancePayInput();
      expect(selfInputDefault.ok).toBe(true);
      if (selfInputDefault.ok) {
        expect(contract.zHrSelfAttendancePayAsk.safeParse(selfInputDefault.payload).success).toBe(
          true,
        );
      }
      expect(buildSelfAttendancePayInput({ month: 'invalid' })).toEqual({
        ok: false,
        reason: 'invalid-month',
      });
    });
  });

  describe('i18n parity, #1210 coworker guard, wiring, and mobile hygiene', () => {
    it('maintains exact vi/en key and placeholder parity with zero em/en dashes and zero coworker chat prompts', () => {
      const viMap = HR_ATTENDANCE_PAY_MESSAGES.vi;
      const enMap = HR_ATTENDANCE_PAY_MESSAGES.en;
      expect(Object.keys(viMap).sort()).toEqual(Object.keys(enMap).sort());

      for (const [key, viVal] of Object.entries(viMap)) {
        const enVal = enMap[key as keyof typeof viMap];
        expect(viVal.trim(), `vi.${key}`).not.toBe('');
        expect(enVal.trim(), `en.${key}`).not.toBe('');
        expect(viVal, `vi.${key}`).not.toMatch(/[—–]/);
        expect(enVal, `en.${key}`).not.toMatch(/[—–]/);
        expect(viVal, `vi.${key}`).not.toMatch(/Hỏi Ly|trợ lý Ly|chatbot/i);
        expect(enVal, `en.${key}`).not.toMatch(/Ask Ly|Ly assistant|chatbot/i);
        expect(viVal.match(/\{\w+\}/g)?.sort() ?? [], `vi.${key}`).toEqual(
          enVal.match(/\{\w+\}/g)?.sort() ?? [],
        );
      }

      const tVi = createTranslator('vi');
      const tEn = createTranslator('en');
      expect(tVi('hr.branchPayrollCost.title')).toContain('chi nhánh');
      expect(tEn('hr.branchPayrollCost.title')).toContain('Branch Payroll Cost');
      expect(tVi('hr.selfAttendancePay.title')).toContain('Chuyên cần');
      expect(tEn('hr.selfAttendancePay.title')).toContain('Attendance Bonus');
    });

    it('verifies SPDX headers, purge wiring, touch-target components, #1210 guard, and zero forbidden imports', () => {
      const filesToAudit = [
        'src/screens/hr/i18n-attendance-pay.ts',
        'src/screens/hr/HrBranchPayrollCostCard.tsx',
        'src/screens/hr/HrSelfAttendancePayCard.tsx',
        'src/screens/hr/HrPayrollCloseSection.tsx',
        'src/screens/hr/HrOpsCommandView.tsx',
        'src/screens/hr/HrWorkspaceScreen.tsx',
        'src/screens/hr/HrAttendanceView.tsx',
        'src/screens/hr/payroll-close-model.ts',
        'src/screens/hr/payroll-close-actions.ts',
      ];

      for (const rel of filesToAudit) {
        const text = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
        expect(text.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), rel).toBe(true);
        expect(text, rel).not.toMatch(/@ludy\/kernel-contract|@ludy\/l10n-vn/);
        expect(text, rel).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
        expect(text, rel).not.toMatch(/\bBuffer\b/);
        expect(text, rel).not.toMatch(
          /AsyncStorage|localStorage|sessionStorage|expo-secure-store|expo-file-system|WebView|Linking\.openURL/,
        );
        expect(text, rel).not.toMatch(
          /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
        );
        expect(text, rel).not.toMatch(/[—–]/);
        expect(text, rel).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|Ly assistant|chatbot/i);
      }

      const workspaceSrc = readFileSync(
        join(MOBILE_ROOT, 'src/screens/hr/HrWorkspaceScreen.tsx'),
        'utf8',
      );
      expect(workspaceSrc).toContain('HR_BRANCH_PAYROLL_COST_QUERY_PREFIX');
      expect(workspaceSrc).toContain('HR_ATTENDANCE_PAY_QUERY_PREFIX');
      expect(workspaceSrc).toContain('hrSelfAttendancePayScopeKey(serverUrl, orgSlug)');
      expect(workspaceSrc).toContain('purgePayrollCloseQueries(qc)');

      const payrollCloseSrc = readFileSync(
        join(MOBILE_ROOT, 'src/screens/hr/HrPayrollCloseSection.tsx'),
        'utf8',
      );
      expect(payrollCloseSrc).toContain('HrBranchPayrollCostCard');
      expect(payrollCloseSrc).toContain('loadHrBranchPayrollCost');
      expect(payrollCloseSrc).toContain('loadHrAttendancePayPreview');

      const attendanceSrc = readFileSync(
        join(MOBILE_ROOT, 'src/screens/hr/HrAttendanceView.tsx'),
        'utf8',
      );
      expect(attendanceSrc).toContain('HrSelfAttendancePayCard');

      const branchCardSrc = readFileSync(
        join(MOBILE_ROOT, 'src/screens/hr/HrBranchPayrollCostCard.tsx'),
        'utf8',
      );
      expect(branchCardSrc).toContain('shouldShowBranchPayrollCostCard');
      expect(branchCardSrc).toContain('canAccessPayrollClose');
      expect(branchCardSrc).toContain('SecondaryButton');

      const selfCardSrc = readFileSync(
        join(MOBILE_ROOT, 'src/screens/hr/HrSelfAttendancePayCard.tsx'),
        'utf8',
      );
      expect(selfCardSrc).toContain('canQuerySelfAttendancePay');
      expect(selfCardSrc).toContain('shouldShowSelfAttendancePayCard');
      expect(selfCardSrc).toContain('SecondaryButton');
    });
  });
});
