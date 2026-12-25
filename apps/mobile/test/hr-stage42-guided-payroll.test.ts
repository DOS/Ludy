// SPDX-License-Identifier: AGPL-3.0-only
// Unit, contract-sync, security, hygiene, touch-target, #1210, and i18n tests for
// Stage 42 S42-4 (issue #12353): Mobile 3-Step Guided Payroll Run Parity (VN + Global),
// 1-Tap MFA Approve, Batch Publish Payslips & Retry, 5-Trigger Cache Purge + Epoch Guard,
// and Ops Pulse Watch Mapping without altering HR_OPS_PILLS.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import { HR_OPS_PULSE_MESSAGES } from '../src/screens/hr/i18n-ops-pulse.ts';
import { HR_PAYROLL_CLOSE_MESSAGES } from '../src/screens/hr/i18n-payroll-close.ts';
import {
  actionFeedItemTitleKey,
  extractGuidedPayrollRunIdFromHref,
  HR_GUIDED_PAYROLL_WATCH_IDS,
  HR_OPS_PILLS,
  resolveActionFeedNavigation,
} from '../src/screens/hr/ops-pulse-model.ts';
import {
  approveHrPayrollRun,
  loadHrGuidedPayrollAiStatus,
  loadHrGuidedPayrollState,
  publishHrGuidedPayslips,
  retryFailedHrPayslipEmails,
  runHrGuidedPayrollBrief,
  runHrGuidedPayrollSyncAll,
} from '../src/screens/hr/payroll-close-actions.ts';
import {
  buildApprovePayrollRunInput,
  buildDeterministicGuidedPayrollBrief,
  buildGuidedPayrollBriefInput,
  buildGuidedPayrollPublishPayslipsInput,
  buildGuidedPayrollStateInput,
  buildGuidedPayrollSyncAllInput,
  buildGuidedSourceItems,
  buildRetryFailedPayslipEmailsInput,
  canRefreshPayrollClose,
  classifyPayrollCloseError,
  countGuidedRetryableEmailFailures,
  evictStaleRunGuidedPayrollQueries,
  extractFailedPayslipEmailEmployeeIds,
  filterGuidedVarianceRows,
  formatSignedPercentDelta,
  formatSignedVndDelta,
  GUIDED_PAYROLL_CACHE_PURGE_TRIGGERS,
  guidedBriefAiReasonMessageKey,
  guidedBriefAiReasonTone,
  guidedCheckLabelKey,
  guidedCheckTone,
  guidedSourceLabelKey,
  guidedSourceStatusTone,
  guidedVarianceReasonLabelKey,
  HR_GUIDED_PAYROLL_CHECK_CODES,
  HR_GUIDED_PAYROLL_QUERY_PREFIX,
  HR_GUIDED_PAYROLL_STEPS,
  hrGuidedPayrollAiStatusQueryKey,
  hrGuidedPayrollScopeKey,
  hrGuidedPayrollStateQueryKey,
  isGuidedFlagAckValid,
  isGuidedVarianceOutlier,
  isTenantCurrent,
  mapRetryFailedEmailResultToPublishSummary,
  NEW_CURRENT_MONTH_RUN_SENTINEL,
  payrollCloseFailureMessageKey,
  purgeGuidedPayrollQueries,
  purgeGuidedPayrollQueriesForTrigger,
  purgePayrollCloseQueries,
  resetPayrollCloseRunScopedState,
  resolvePayrollCloseSelection,
  selectCurrentGuidedPayrollBrief,
  type HrGuidedPayrollVarianceReason,
  type HrGuidedPayrollVarianceRow,
  type HrPayrollGuidedPublishPayslipsResult,
  type HrPayrollGuidedStateResult,
  type HrPayrollGuidedSyncAllResult,
  type HrPayrollRunSummary,
} from '../src/screens/hr/payroll-close-model.ts';
import { resolveInitialSelfOnboardingFilter } from '../src/screens/hr/self-onboarding-model.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface HrStage42ContractExports {
  zHrPayrollGuidedStateAsk: ContractSchema;
  zHrPayrollGuidedSyncAllInput: ContractSchema;
  zHrPayrollGuidedPublishPayslipsInput: ContractSchema;
  zHrPayrollGuidedAiStatusInput: ContractSchema;
  zHrPayrollGuidedBriefAsk: ContractSchema;
  zHrPayrollGuidedBriefResult: ContractSchema;
  zHrRunApprove: ContractSchema;
  zHrPayslipEmailSend: ContractSchema;
}

interface PackageManifest {
  exports?: Record<string, string | { default?: string; import?: string }>;
  main?: string;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const RUN_ID_A = '00000000-0000-4000-8000-000000042001';
const RUN_ID_B = '00000000-0000-4000-8000-000000042002';
const LEGAL_ENTITY_ID = '00000000-0000-4000-8000-000000042003';
const EMP_ID_1 = '00000000-0000-4000-8000-000000042004';
const EMP_ID_2 = '00000000-0000-4000-8000-000000042005';
const LINE_ID_1 = '00000000-0000-4000-8000-000000042006';
const LINE_ID_2 = '00000000-0000-4000-8000-000000042007';
const USER_OWNER_ID = '00000000-0000-4000-8000-000000042008';
const VALID_FINGERPRINT = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

function resolvePackageEntry(packageRelDir: string): string {
  const pkgDir = join(REPO_ROOT, packageRelDir);
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as PackageManifest;
  const rootExport = pkg.exports?.['.'];
  const relEntry =
    typeof rootExport === 'string'
      ? rootExport
      : (rootExport?.import ?? rootExport?.default ?? pkg.main ?? 'src/index.ts');
  return pathToFileURL(join(pkgDir, relEntry)).href;
}

function makeVarianceRow(overrides?: Partial<HrGuidedPayrollVarianceRow>): HrGuidedPayrollVarianceRow {
  return {
    lineId: LINE_ID_1,
    employeeId: EMP_ID_1,
    employeeName: 'Nguyen Minh Anh',
    currentGross: '22000000',
    currentNet: '19800000',
    priorNet: '15000000',
    deltaNet: '4800000',
    deltaPercent: '32.00',
    componentDeltas: {
      baseWage: '3000000',
      allowances: '500000',
      overtimeAndNight: '1500000',
      bonusAndRetro: '0',
      leaveAndBhxhReduction: '0',
      pitAndInsurance: '-200000',
      deductionsAndAdvance: '0',
    },
    reasons: ['net_jump_over_20pct', 'overtime_change'],
    flags: [],
    editable: true,
    ...overrides,
  };
}

function makeGuidedState(
  overrides?: Partial<HrPayrollGuidedStateResult>,
): HrPayrollGuidedStateResult {
  const base: HrPayrollGuidedStateResult = {
    legalEntityId: LEGAL_ENTITY_ID,
    employerName: 'Cong ty TNHH Ludy VN',
    month: '2026-12',
    recommendedStep: 2,
    inputs: {
      run: {
        runId: RUN_ID_A,
        status: 'draft',
        month: '2026-12',
        currency: 'VND',
        localizationPack: 'vn',
        fingerprint: VALID_FINGERPRINT,
        workingDays: '22',
        approvable: true,
        obstacles: [],
        approvedAt: null,
        headcount: 2,
      },
      sources: {
        timesheetStatus: 'locked',
        leaveApproved: 3,
        leavePending: 0,
        overtimeApproved: 2,
        overtimePending: 1,
        stage6bPendingSync: 1,
        stage8cAllowances: 4,
        attendancePayReady: true,
        unsyncedCommissions: 2,
        globalDeductionRulesCount: 0,
        scheduledPayChangesDue: 0,
      },
      onboardingBlockers: [
        {
          employeeId: EMP_ID_2,
          displayName: 'Tran Gia Bao',
          payrollBlockingMissing: ['bankPayout'],
          completenessDone: 3,
          completenessTotal: 4,
        },
      ],
      onboardingBlockersTotal: 1,
      onboardingBlockersTruncated: false,
    },
    variance: {
      hasRun: true,
      baselineRunId: RUN_ID_B,
      baselineMonth: '2026-11',
      totals: {
        gross: {
          current: '42000000',
          baseline: '35000000',
          deltaAmount: '7000000',
          deltaPercent: '20.00',
        },
        net: {
          current: '37800000',
          baseline: '31500000',
          deltaAmount: '6300000',
          deltaPercent: '20.00',
        },
        employerCost: {
          current: '49500000',
          baseline: '41200000',
          deltaAmount: '8300000',
          deltaPercent: '20.15',
        },
        employeeInsurance: {
          current: '3150000',
          baseline: '2625000',
          deltaAmount: '525000',
          deltaPercent: '20.00',
        },
        pit: {
          current: '1050000',
          baseline: '875000',
          deltaAmount: '175000',
          deltaPercent: '20.00',
        },
      },
      headcount: {
        current: 2,
        baseline: 2,
        joiners: 0,
        leavers: 0,
        unchanged: 2,
        flaggedCount: 1,
      },
      rows: [
        makeVarianceRow(),
        makeVarianceRow({
          lineId: LINE_ID_2,
          employeeId: EMP_ID_2,
          employeeName: 'Tran Gia Bao',
          currentGross: '20000000',
          currentNet: '18000000',
          priorNet: '16500000',
          deltaNet: '1500000',
          deltaPercent: '9.09',
          reasons: [],
          flags: [],
        }),
      ],
      totalRowCount: 2,
      truncated: false,
      checks: [
        {
          code: 'guided_unsynced_inputs',
          severity: 'warn',
          count: 3,
          llmCost: 0,
          aliases: [],
          summaryVi: 'Con 3 nguon dau vao chua dong bo vao ky luong nhap.',
          summaryEn: '3 input source items have not been synced into the draft pay run.',
        },
        {
          code: 'guided_onboarding_payroll_blockers',
          severity: 'warn',
          count: 1,
          llmCost: 0,
          aliases: ['E2'],
          summaryVi: 'Con 1 nhan su thieu thong tin chan luong.',
          summaryEn: '1 employee is missing payroll-blocking onboarding fields.',
        },
        {
          code: 'guided_variance_outlier',
          severity: 'warn',
          count: 1,
          llmCost: 0,
          aliases: ['E1'],
          summaryVi: '1 nhan su co bien dong thuc linh tren 20%.',
          summaryEn: '1 employee has net pay variance above 20%.',
        },
        {
          code: 'guided_compliance_blockers',
          severity: 'info',
          count: 0,
          llmCost: 0,
          aliases: [],
          summaryVi: 'Khong co loi chan phe duyet.',
          summaryEn: 'No pre-approval compliance blockers detected.',
        },
      ],
    },
    finalize: {
      canApprove: true,
      requiresFlagAck: true,
      flaggedCount: 1,
      staleCount: 0,
      refusedCount: 0,
      blockingRulesCount: 0,
      payslips: {
        receipts: {
          eligibleCount: 2,
          publishedCount: 0,
          viewedCount: 0,
          confirmedCount: 0,
          disputedCount: 0,
        },
        email: {
          totalEligible: 2,
          readyToSend: 2,
          queued: 0,
          sent: 0,
          failed: 0,
          skippedNoEmail: 0,
        },
        chat: {
          enabledChannelsCount: 1,
          eligibleCount: 2,
          optedInCount: 1,
          notifiedCount: 0,
        },
      },
      payout: {
        showVietQr: true,
        payableCount: 2,
        bankReadyCount: 1,
        missingBankCount: 1,
        financeInstalled: true,
        glPosted: false,
      },
    },
  };
  return { ...base, ...overrides };
}

function makeGlobalGuidedState(): HrPayrollGuidedStateResult {
  const vn = makeGuidedState();
  return {
    ...vn,
    employerName: 'Acme Global Inc',
    inputs: {
      ...vn.inputs,
      run: {
        ...vn.inputs.run,
        currency: 'USD',
        localizationPack: 'global',
      },
      sources: {
        ...vn.inputs.sources,
        globalDeductionRulesCount: 2,
      },
    },
    variance: {
      ...vn.variance,
      totals: {
        ...vn.variance.totals,
        gross: {
          current: '123456789012345.67',
          baseline: '123456789000000.00',
          deltaAmount: '12345.67',
          deltaPercent: '0.01',
        },
        net: {
          current: '98765432109876.54',
          baseline: '98765432100000.00',
          deltaAmount: '9876.54',
          deltaPercent: '0.01',
        },
      },
    },
    finalize: {
      ...vn.finalize,
      payout: {
        ...vn.finalize.payout,
        showVietQr: false,
      },
    },
  };
}

describe('Stage 42 S42-4: Contract Zod Schema Sync (@ludy/kernel-contract)', () => {
  it('validates all Mobile Guided Payroll builders and deterministic brief against server Zod schemas', async () => {
    const contract = (await import(
      resolvePackageEntry('packages/kernel-contract')
    )) as HrStage42ContractExports;

    const stateAsk = buildGuidedPayrollStateInput({
      runId: RUN_ID_A,
      month: '2026-12',
      legalEntityId: LEGAL_ENTITY_ID,
    });
    expect(stateAsk.ok).toBe(true);
    if (stateAsk.ok) {
      expect(contract.zHrPayrollGuidedStateAsk.safeParse(stateAsk.payload).success).toBe(true);
    }
    expect(buildGuidedPayrollStateInput({ month: '2026-13' })).toEqual({
      ok: false,
      reason: 'invalid-month',
    });

    const syncInput = buildGuidedPayrollSyncAllInput({
      runId: RUN_ID_A,
      month: '2026-12',
      legalEntityId: LEGAL_ENTITY_ID,
      openIfMissing: true,
      workingDays: '22',
    });
    expect(syncInput.ok).toBe(true);
    if (syncInput.ok) {
      expect(contract.zHrPayrollGuidedSyncAllInput.safeParse(syncInput.payload).success).toBe(true);
    }
    expect(buildGuidedPayrollSyncAllInput({})).toEqual({
      ok: false,
      reason: 'invalid-month',
    });

    const retryEmailInput = buildRetryFailedPayslipEmailsInput(RUN_ID_A, [
      EMP_ID_1,
      EMP_ID_1,
      ' ',
    ]);
    expect(retryEmailInput.ok).toBe(true);
    if (retryEmailInput.ok) {
      expect(retryEmailInput.payload).toEqual({
        runId: RUN_ID_A,
        noticeKind: 'payslip',
        employeeIds: [EMP_ID_1],
        resendFailed: true,
      });
      expect(contract.zHrPayslipEmailSend.safeParse(retryEmailInput.payload).success).toBe(true);
    }
    expect(buildRetryFailedPayslipEmailsInput('  ')).toEqual({
      ok: false,
      reason: 'invalid-run-id',
    });

    const publishDefault = buildGuidedPayrollPublishPayslipsInput({ runId: RUN_ID_A });
    expect(publishDefault.ok).toBe(true);
    if (publishDefault.ok) {
      expect(publishDefault.payload).toEqual({
        runId: RUN_ID_A,
        publishReceipts: true,
        sendEmails: false,
        notifyChat: false,
      });
      expect(
        contract.zHrPayrollGuidedPublishPayslipsInput.safeParse(publishDefault.payload).success,
      ).toBe(true);
    }

    const publishRetry = buildGuidedPayrollPublishPayslipsInput({
      runId: RUN_ID_A,
      publishReceipts: false,
      sendEmails: true,
      notifyChat: false,
    });
    expect(publishRetry.ok).toBe(true);
    if (publishRetry.ok) {
      expect(
        contract.zHrPayrollGuidedPublishPayslipsInput.safeParse(publishRetry.payload).success,
      ).toBe(true);
    }

    expect(contract.zHrPayrollGuidedAiStatusInput.safeParse({}).success).toBe(true);

    const briefAsk = buildGuidedPayrollBriefInput({
      runId: RUN_ID_A,
      month: '2026-12',
      legalEntityId: LEGAL_ENTITY_ID,
      lang: 'vi',
    });
    expect(briefAsk.ok).toBe(true);
    if (briefAsk.ok) {
      expect(contract.zHrPayrollGuidedBriefAsk.safeParse(briefAsk.payload).success).toBe(true);
    }

    const vnBrief = buildDeterministicGuidedPayrollBrief({
      state: makeGuidedState(),
      locale: 'vi',
      orgBaseCurrency: 'VND',
      reason: 'off',
    });
    expect(contract.zHrPayrollGuidedBriefResult.safeParse(vnBrief).success).toBe(true);

    const globalBrief = buildDeterministicGuidedPayrollBrief({
      state: makeGlobalGuidedState(),
      locale: 'en',
      orgBaseCurrency: 'USD',
      reason: 'budget',
    });
    expect(contract.zHrPayrollGuidedBriefResult.safeParse(globalBrief).success).toBe(true);

    const approveInput = buildApprovePayrollRunInput({
      runId: RUN_ID_A,
      fingerprint: VALID_FINGERPRINT.toUpperCase(),
      acceptFlags: true,
    });
    expect(approveInput.ok).toBe(true);
    if (approveInput.ok) {
      expect(approveInput.payload).toEqual({
        runId: RUN_ID_A,
        fingerprint: VALID_FINGERPRINT,
        acceptFlags: true,
      });
      expect(contract.zHrRunApprove.safeParse(approveInput.payload).success).toBe(true);
    }
    expect(
      buildApprovePayrollRunInput({ runId: RUN_ID_A, fingerprint: 'short-invalid' }),
    ).toEqual({ ok: false, reason: 'invalid-fingerprint' });
    expect(
      buildApprovePayrollRunInput({ runId: '   ', fingerprint: VALID_FINGERPRINT }),
    ).toEqual({ ok: false, reason: 'invalid-run-id' });
  });
});

describe('Stage 42 S42-4: VN + Global Parity, 3-Step Logic, Decimal Formatting & AI-Off Checks', () => {
  it('omits VN-only sources on Global Mode and preserves VN sources on VN Mode', () => {
    const state = makeGuidedState();
    const vnItems = buildGuidedSourceItems(state.inputs.sources, 'vn');
    const vnKinds = vnItems.map((i) => i.kind);
    expect(vnKinds).toContain('attendance_pay');
    expect(vnKinds).toContain('commissions');
    expect(vnKinds).not.toContain('global_deductions');

    const globalState = makeGlobalGuidedState();
    const globalItems = buildGuidedSourceItems(globalState.inputs.sources, 'global');
    const globalKinds = globalItems.map((i) => i.kind);
    expect(globalKinds).not.toContain('attendance_pay');
    expect(globalKinds).not.toContain('commissions');
    expect(globalKinds).toContain('global_deductions');

    for (const item of [...vnItems, ...globalItems]) {
      expect(guidedSourceLabelKey(item.kind)).toMatch(/^hr\.payrollClose\.guided\.source\./);
      expect(['success', 'warn', 'info']).toContain(guidedSourceStatusTone(item.status));
    }

    // #12651: due scheduled pay changes surface as pending source item on both VN and Global
    const dueSources = { ...state.inputs.sources, scheduledPayChangesDue: 2 };
    const dueItem = buildGuidedSourceItems(dueSources, 'vn').find(
      (i) => i.kind === 'scheduled_pay_changes',
    );
    expect(dueItem).toEqual({
      kind: 'scheduled_pay_changes',
      status: 'pending',
      pendingCount: 2,
      syncedCount: 0,
    });
    const cleanItem = buildGuidedSourceItems(state.inputs.sources, 'global').find(
      (i) => i.kind === 'scheduled_pay_changes',
    );
    expect(cleanItem).toEqual({
      kind: 'scheduled_pay_changes',
      status: 'ready',
      pendingCount: 0,
      syncedCount: 0,
    });
  });

  it('preserves decimal string precision without JS float rounding and has zero VN leakage on Global brief', () => {
    const globalState = makeGlobalGuidedState();
    const brief = buildDeterministicGuidedPayrollBrief({
      state: globalState,
      locale: 'en',
      orgBaseCurrency: 'USD',
      reason: 'off',
    });
    expect(brief.currency).toBe('USD');
    expect(brief.localizationPack).toBe('global');
    expect(brief.tainted).toBe(true);
    expect(brief.humanApprovalRequired).toBe(true);
    expect(brief.ai).toEqual({ ok: false, reason: 'off' });
    expect(brief.summary).toContain('98,765,432,109,876.54');
    expect(brief.summary).not.toMatch(/BHXH|BHYT|BHTN|VietQR|VND/i);

    expect(formatSignedVndDelta('123456789012345.67', 'en', 'USD')).toContain(
      '123,456,789,012,345.67',
    );
    expect(formatSignedPercentDelta('-22.50', 'en')).toBe('-22.5%');
    expect(formatSignedPercentDelta('-22.54', 'en')).toBe('-22.54%');
    expect(formatSignedPercentDelta('0', 'vi')).toBe('0%');
  });

  it('covers all 4 deterministic llmCost: 0 checks, 10 variance reasons, and outlier filtering', () => {
    expect(HR_GUIDED_PAYROLL_STEPS).toEqual([1, 2, 3]);
    expect(HR_GUIDED_PAYROLL_CHECK_CODES).toHaveLength(4);
    for (const code of HR_GUIDED_PAYROLL_CHECK_CODES) {
      expect(guidedCheckLabelKey(code)).toBe(`hr.payrollClose.guided.check.${code}`);
    }
    expect(guidedCheckTone({ severity: 'block', count: 1 })).toBe('danger');
    expect(guidedCheckTone({ severity: 'warn', count: 1 })).toBe('warn');
    expect(guidedCheckTone({ severity: 'info', count: 0 })).toBe('info');

    const allReasons: HrGuidedPayrollVarianceReason[] = [
      'new_hire',
      'leaver',
      'probation_end',
      'base_wage_change',
      'overtime_change',
      'bonus_or_retro',
      'leave_or_bhxh',
      'deduction_or_advance',
      'net_jump_over_20pct',
      'refused_line',
    ];
    for (const reason of allReasons) {
      expect(guidedVarianceReasonLabelKey(reason)).toBe(`hr.payrollClose.guided.reason.${reason}`);
    }

    const state = makeGuidedState();
    expect(filterGuidedVarianceRows(state.variance.rows, true)).toHaveLength(1);
    expect(filterGuidedVarianceRows(state.variance.rows, false)).toHaveLength(2);
    expect(isGuidedVarianceOutlier(state.variance.rows[0]!)).toBe(true);
    expect(isGuidedVarianceOutlier(state.variance.rows[1]!)).toBe(false);

    for (const aiReason of ['ok', 'off', 'budget', 'rate_limited', 'refused', 'unavailable'] as const) {
      expect(guidedBriefAiReasonMessageKey(aiReason)).toBe(
        `hr.payrollClose.guided.ly.aiState.${aiReason}`,
      );
      expect(['info', 'warn']).toContain(guidedBriefAiReasonTone(aiReason));
    }
  });
});

describe('Stage 42 S42-4: RBAC, Biometric/Offline 0-RPC Guards, MFA Approve & Publish Retry Chain', () => {
  function makeMockClient() {
    const state = vi.fn(async () => makeGuidedState());
    const aiStatus = vi.fn(async () => ({ aiStopped: false, aiBudgetSpent: false }));
    const syncAll = vi.fn(
      async (): Promise<HrPayrollGuidedSyncAllResult> => ({
        runId: RUN_ID_A,
        legalEntityId: LEGAL_ENTITY_ID,
        month: '2026-12',
        openedRun: true,
        fingerprint: VALID_FINGERPRINT,
        totalUpdatedLines: 2,
        totalSkippedManualOverrides: 0,
        sources: [],
      }),
    );
    const brief = vi.fn(async () =>
      buildDeterministicGuidedPayrollBrief({ state: makeGuidedState(), locale: 'vi' }),
    );
    const approve = vi.fn(async () => ({ runId: RUN_ID_A }));
    const emailList = vi.fn(async () => ({
      runId: RUN_ID_A,
      month: '2026-12',
      runStatus: 'approved',
      summary: {
        totalEligible: 2,
        readyToSend: 1,
        queued: 0,
        sent: 0,
        failed: 1,
        skippedNoEmail: 0,
      },
      rows: [
        {
          id: null,
          legalEntityId: LEGAL_ENTITY_ID,
          runId: RUN_ID_A,
          employeeId: EMP_ID_1,
          employeeName: 'Nguyen Van A',
          noticeKind: 'payslip' as const,
          status: 'failed' as const,
          mailMessageId: null,
          recipientHint: 'a***@ludy.vn',
          providerMessageId: null,
          errorCode: 'SMTP_TEMP',
          queuedAt: null,
          sentAt: null,
          failedAt: '2026-12-24T00:00:00Z',
          updatedAt: '2026-12-24T00:00:00Z',
        },
        {
          id: null,
          legalEntityId: LEGAL_ENTITY_ID,
          runId: RUN_ID_A,
          employeeId: EMP_ID_2,
          employeeName: 'Tran Thi B',
          noticeKind: 'payslip' as const,
          status: 'ready' as const,
          mailMessageId: null,
          recipientHint: 'b***@ludy.vn',
          providerMessageId: null,
          errorCode: null,
          queuedAt: null,
          sentAt: null,
          failedAt: null,
          updatedAt: null,
        },
        {
          id: null,
          legalEntityId: LEGAL_ENTITY_ID,
          runId: RUN_ID_A,
          employeeId: EMP_ID_2,
          employeeName: 'Tran Thi B',
          noticeKind: 'tax_03_tncn' as const,
          status: 'failed' as const,
          mailMessageId: null,
          recipientHint: 'b***@ludy.vn',
          providerMessageId: null,
          errorCode: 'SMTP_TEMP',
          queuedAt: null,
          sentAt: null,
          failedAt: '2026-12-24T00:00:00Z',
          updatedAt: '2026-12-24T00:00:00Z',
        },
      ],
    }));
    const emailSend = vi.fn(async () => ({
      runId: RUN_ID_A,
      noticeKind: 'payslip' as const,
      queuedCount: 1,
      skippedAlreadySentCount: 0,
      skippedInFlightCount: 0,
      skippedFailedCount: 0,
      skippedNoEmailCount: 0,
      suppressedCount: 0,
    }));
    const publishPayslips = vi.fn(
      async (): Promise<HrPayrollGuidedPublishPayslipsResult> => ({
        runId: RUN_ID_A,
        month: '2026-12',
        receiptsPublished: 2,
        receiptsAlreadyPublished: 0,
        emailsQueued: 1,
        emailsAlreadySent: 0,
        emailsSkippedNoEmail: 0,
        emailsSkippedInFlight: 0,
        emailsSkippedFailed: 1,
        emailsSuppressed: 0,
        chatQueued: 1,
        chatAlreadyNotified: 0,
        chatOptedIn: 1,
      }),
    );
    const client = {
      hr: {
        payroll: {
          guided: { state, aiStatus, syncAll, brief, publishPayslips },
          runs: { approve },
          payslips: { emailList, emailSend },
        },
      },
    } as unknown as LudyClient;
    return {
      client,
      state,
      aiStatus,
      syncAll,
      brief,
      approve,
      publishPayslips,
      emailList,
      emailSend,
    };
  }

  it('blocks non-owner/admin, locked biometric gate, and offline mode with 0 RPC calls across all 6 guided actions', async () => {
    const mocks = makeMockClient();

    for (const role of ['member', 'viewer'] as const) {
      const deps = { client: mocks.client, isOffline: false, isGateUnlocked: () => true };
      expect((await loadHrGuidedPayrollState(deps, { month: '2026-12' }, role)).ok).toBe(false);
      expect((await loadHrGuidedPayrollAiStatus(deps, role)).ok).toBe(false);
      expect((await runHrGuidedPayrollSyncAll(deps, { month: '2026-12' }, role)).ok).toBe(false);
      expect((await runHrGuidedPayrollBrief(deps, { runId: RUN_ID_A, lang: 'vi' }, role)).ok).toBe(
        false,
      );
      expect(
        (await approveHrPayrollRun(deps, { runId: RUN_ID_A, fingerprint: VALID_FINGERPRINT }, role))
          .ok,
      ).toBe(false);
      expect((await publishHrGuidedPayslips(deps, { runId: RUN_ID_A }, role)).ok).toBe(false);
      expect((await retryFailedHrPayslipEmails(deps, RUN_ID_A, role)).ok).toBe(false);
    }

    const lockedDeps = { client: mocks.client, isOffline: false, isGateUnlocked: () => false };
    expect(await loadHrGuidedPayrollState(lockedDeps, { month: '2026-12' }, 'owner')).toEqual({
      ok: false,
      reason: 'biometric-locked',
    });
    expect(await runHrGuidedPayrollSyncAll(lockedDeps, { month: '2026-12' }, 'owner')).toEqual({
      ok: false,
      reason: 'biometric-locked',
    });
    expect(
      await approveHrPayrollRun(
        lockedDeps,
        { runId: RUN_ID_A, fingerprint: VALID_FINGERPRINT },
        'owner',
      ),
    ).toEqual({ ok: false, reason: 'biometric-locked' });
    expect(await publishHrGuidedPayslips(lockedDeps, { runId: RUN_ID_A }, 'owner')).toEqual({
      ok: false,
      reason: 'biometric-locked',
    });
    expect(await retryFailedHrPayslipEmails(lockedDeps, RUN_ID_A, 'owner')).toEqual({
      ok: false,
      reason: 'biometric-locked',
    });

    const offlineDeps = { client: mocks.client, isOffline: true, isGateUnlocked: () => true };
    expect(await loadHrGuidedPayrollState(offlineDeps, { month: '2026-12' }, 'owner')).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(await loadHrGuidedPayrollAiStatus(offlineDeps, 'owner')).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(await runHrGuidedPayrollSyncAll(offlineDeps, { month: '2026-12' }, 'owner')).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(
      await runHrGuidedPayrollBrief(offlineDeps, { runId: RUN_ID_A, lang: 'en' }, 'owner'),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await approveHrPayrollRun(
        offlineDeps,
        { runId: RUN_ID_A, fingerprint: VALID_FINGERPRINT },
        'owner',
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(await publishHrGuidedPayslips(offlineDeps, { runId: RUN_ID_A }, 'owner')).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(await retryFailedHrPayslipEmails(offlineDeps, RUN_ID_A, 'owner')).toEqual({
      ok: false,
      reason: 'offline',
    });

    expect(mocks.state).not.toHaveBeenCalled();
    expect(mocks.aiStatus).not.toHaveBeenCalled();
    expect(mocks.syncAll).not.toHaveBeenCalled();
    expect(mocks.brief).not.toHaveBeenCalled();
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(mocks.publishPayslips).not.toHaveBeenCalled();
    expect(mocks.emailList).not.toHaveBeenCalled();
    expect(mocks.emailSend).not.toHaveBeenCalled();
  });

  it('runs Sync All -> MFA Step-Up Approve -> Batch Publish -> Failed-Email Retry cleanly and classifies CAS/compliance errors', async () => {
    const mocks = makeMockClient();
    const deps = { client: mocks.client, isOffline: false, isGateUnlocked: () => true };

    const syncRes = await runHrGuidedPayrollSyncAll(
      deps,
      { month: '2026-12', openIfMissing: true },
      'owner',
    );
    expect(syncRes.ok).toBe(true);
    expect(mocks.syncAll).toHaveBeenCalledWith({ month: '2026-12', openIfMissing: true });

    // First approve attempt returns kernel-step-up (403 STEP_UP_REQUIRED)
    mocks.approve.mockRejectedValueOnce(
      Object.assign(new Error('step-up required'), { code: 'STEP_UP_REQUIRED', status: 403 }),
    );
    const stepUpRes = await approveHrPayrollRun(
      deps,
      { runId: RUN_ID_A, fingerprint: VALID_FINGERPRINT, acceptFlags: true },
      'owner',
    );
    expect(stepUpRes).toMatchObject({ ok: false, reason: 'kernel-step-up' });

    // Second approve attempt after MFA step-up succeeds
    const approvedRes = await approveHrPayrollRun(
      deps,
      { runId: RUN_ID_A, fingerprint: VALID_FINGERPRINT, acceptFlags: true },
      'owner',
    );
    expect(approvedRes.ok).toBe(true);
    expect(mocks.approve).toHaveBeenLastCalledWith({
      runId: RUN_ID_A,
      fingerprint: VALID_FINGERPRINT,
      acceptFlags: true,
    });

    // Batch publish returns 1 failed email -> retry helper detects 1 retryable failure
    const pubRes = await publishHrGuidedPayslips(
      deps,
      { runId: RUN_ID_A, publishReceipts: true, sendEmails: true, notifyChat: true },
      'owner',
    );
    expect(pubRes.ok).toBe(true);
    if (pubRes.ok) {
      expect(countGuidedRetryableEmailFailures(pubRes.value, makeGuidedState())).toBe(1);
    }

    // Retry ONLY failed payslip emails (ignoring ready rows and tax_03_tncn rows)
    const retryRes = await retryFailedHrPayslipEmails(deps, RUN_ID_A, 'owner');
    expect(retryRes.ok).toBe(true);
    expect(mocks.emailList).toHaveBeenCalledWith({ runId: RUN_ID_A });
    expect(mocks.emailSend).toHaveBeenCalledWith({
      runId: RUN_ID_A,
      noticeKind: 'payslip',
      employeeIds: [EMP_ID_1],
      resendFailed: true,
    });
    if (retryRes.ok) {
      const mapped = mapRetryFailedEmailResultToPublishSummary(retryRes.value, '2026-12');
      expect(mapped.emailsQueued).toBe(1);
      expect(mapped.emailsSkippedFailed).toBe(0);
    }

    // When emailList has 0 failed payslip rows, retry returns 0 queued without calling emailSend
    mocks.emailList.mockResolvedValueOnce({
      runId: RUN_ID_A,
      month: '2026-12',
      runStatus: 'approved',
      summary: {
        totalEligible: 1,
        readyToSend: 1,
        queued: 0,
        sent: 0,
        failed: 0,
        skippedNoEmail: 0,
      },
      rows: [
        {
          id: null,
          legalEntityId: LEGAL_ENTITY_ID,
          runId: RUN_ID_A,
          employeeId: EMP_ID_2,
          employeeName: 'Tran Thi B',
          noticeKind: 'payslip' as const,
          status: 'ready' as const,
          mailMessageId: null,
          recipientHint: 'b***@ludy.vn',
          providerMessageId: null,
          errorCode: null,
          queuedAt: null,
          sentAt: null,
          failedAt: null,
          updatedAt: null,
        },
      ],
    });
    mocks.emailSend.mockClear();
    const emptyRetryRes = await retryFailedHrPayslipEmails(deps, RUN_ID_A, 'owner');
    expect(emptyRetryRes.ok).toBe(true);
    expect(mocks.emailSend).not.toHaveBeenCalled();
    if (emptyRetryRes.ok) {
      expect(emptyRetryRes.value.queuedCount).toBe(0);
    }
    expect(
      extractFailedPayslipEmailEmployeeIds([
        { employeeId: EMP_ID_1, noticeKind: 'payslip', status: 'failed' },
        { employeeId: EMP_ID_2, noticeKind: 'payslip', status: 'ready' },
        { employeeId: EMP_ID_2, noticeKind: 'tax_03_tncn', status: 'failed' },
      ]),
    ).toEqual([EMP_ID_1]);

    // Clearing publishResult on refresh drops stale retryable count when server state reports 0 failed
    expect(countGuidedRetryableEmailFailures(null, makeGuidedState())).toBe(0);

    // Ly risk brief is bound to (runId, fingerprint) and automatically invalidated after Sync All / Approve
    const sampleBrief = buildDeterministicGuidedPayrollBrief({
      state: makeGuidedState(),
      locale: 'vi',
    });
    const briefState = {
      source: 'server' as const,
      runId: RUN_ID_A,
      fingerprint: VALID_FINGERPRINT,
      data: sampleBrief,
    };
    expect(selectCurrentGuidedPayrollBrief(briefState, RUN_ID_A, VALID_FINGERPRINT)).toBe(
      sampleBrief,
    );
    expect(selectCurrentGuidedPayrollBrief(briefState, RUN_ID_A, '0'.repeat(64))).toBeNull();
    expect(selectCurrentGuidedPayrollBrief(briefState, RUN_ID_B, VALID_FINGERPRINT)).toBeNull();
    expect(selectCurrentGuidedPayrollBrief(null, RUN_ID_A, VALID_FINGERPRINT)).toBeNull();

    // Compliance-flag ack is bound to (runId, fingerprint) and invalidates when either changes
    const ack = { runId: RUN_ID_A, fingerprint: VALID_FINGERPRINT };
    expect(isGuidedFlagAckValid(ack, RUN_ID_A, VALID_FINGERPRINT)).toBe(true);
    expect(isGuidedFlagAckValid(ack, RUN_ID_A, '0'.repeat(64))).toBe(false);
    expect(isGuidedFlagAckValid(ack, RUN_ID_B, VALID_FINGERPRINT)).toBe(false);
    expect(isGuidedFlagAckValid(null, RUN_ID_A, VALID_FINGERPRINT)).toBe(false);

    // Refresh guard prevents bumping epoch while a guided mutation is in flight
    expect(
      canRefreshPayrollClose({
        gateUnlocked: true,
        isReadOnly: false,
        syncBusy: false,
        publishBusy: false,
        approveBusy: false,
      }),
    ).toBe(true);
    expect(
      canRefreshPayrollClose({
        gateUnlocked: true,
        isReadOnly: false,
        syncBusy: true,
        publishBusy: false,
        approveBusy: false,
      }),
    ).toBe(false);
    expect(
      canRefreshPayrollClose({
        gateUnlocked: true,
        isReadOnly: false,
        syncBusy: false,
        publishBusy: true,
        approveBusy: false,
      }),
    ).toBe(false);
    expect(
      canRefreshPayrollClose({
        gateUnlocked: true,
        isReadOnly: false,
        syncBusy: false,
        publishBusy: false,
        approveBusy: true,
      }),
    ).toBe(false);

    // Error classifications for approve/sync
    const errorMatrix: ReadonlyArray<[string, number, string]> = [
      ['HR_RUN_NOT_DRAFT', 409, 'run-not-draft'],
      ['HR_RUN_CHANGED', 409, 'run-changed'],
      ['HR_RUN_STALE', 409, 'run-stale'],
      ['HR_PAYROLL_SCHEDULED_PAY_CHANGES_DUE', 409, 'scheduled-pay-changes-due'],
      ['HR_RUN_EMPTY', 422, 'run-empty'],
      ['HR_RUN_HAS_REFUSED', 422, 'run-has-refused'],
      ['HR_FLAGS_NOT_ACCEPTED', 422, 'flags-not-accepted'],
      ['HR_RULES_COMMENTARY', 422, 'rules-commentary'],
    ];
    for (const [code, status, expectedReason] of errorMatrix) {
      const classified = classifyPayrollCloseError(Object.assign(new Error(code), { code, status }));
      expect(classified.reason).toBe(expectedReason);
      expect(payrollCloseFailureMessageKey(classified.reason)).toMatch(/^hr\./);
    }
  });
});

describe('Stage 42 S42-4: 5-Trigger Cache Purge, gcTime: 0, Run-Switch Eviction & Tenant Epoch Guard', () => {
  it('purges ["hr", "guided-payroll"] across all 5 triggers, cascades from purgePayrollCloseQueries, and enforces isTenantCurrent', () => {
    expect(HR_GUIDED_PAYROLL_QUERY_PREFIX).toEqual(['hr', 'guided-payroll']);
    expect(GUIDED_PAYROLL_CACHE_PURGE_TRIGGERS).toEqual([
      'logout',
      'org-switch',
      'background-lock',
      'session-expired',
      'biometric-lock',
    ]);

    const serverUrl = 'https://app.ludy.vn';
    const orgSlug = 'acme-vn';
    const stateKeyA = hrGuidedPayrollStateQueryKey(
      serverUrl,
      orgSlug,
      USER_OWNER_ID,
      RUN_ID_A,
      '2026-12',
      LEGAL_ENTITY_ID,
    );
    const stateKeyB = hrGuidedPayrollStateQueryKey(
      serverUrl,
      orgSlug,
      USER_OWNER_ID,
      RUN_ID_B,
      '2026-11',
      LEGAL_ENTITY_ID,
    );
    const aiKey = hrGuidedPayrollAiStatusQueryKey(serverUrl, orgSlug, USER_OWNER_ID);
    const unrelatedKey = ['hr', 'profile', serverUrl, orgSlug, USER_OWNER_ID] as const;

    for (const trigger of GUIDED_PAYROLL_CACHE_PURGE_TRIGGERS) {
      const qc = new QueryClient();
      qc.setQueryData(stateKeyA, makeGuidedState());
      qc.setQueryData(aiKey, { aiStopped: false, aiBudgetSpent: false });
      qc.setQueryData(unrelatedKey, { linked: true });

      purgeGuidedPayrollQueriesForTrigger(qc, trigger);

      expect(qc.getQueryData(stateKeyA), trigger).toBeUndefined();
      expect(qc.getQueryData(aiKey), trigger).toBeUndefined();
      expect(qc.getQueryData(unrelatedKey), trigger).toEqual({ linked: true });
    }

    // Cascade from purgePayrollCloseQueries
    const qcCascade = new QueryClient();
    qcCascade.setQueryData(stateKeyA, makeGuidedState());
    purgePayrollCloseQueries(qcCascade);
    expect(qcCascade.getQueryData(stateKeyA)).toBeUndefined();

    // Run-switch eviction preserves nextRunId and evicts stale run
    const qcSwitch = new QueryClient();
    qcSwitch.setQueryData(stateKeyA, makeGuidedState());
    qcSwitch.setQueryData(stateKeyB, makeGuidedState());
    let guidedCleared = 0;
    resetPayrollCloseRunScopedState({
      qc: qcSwitch,
      nextRunId: RUN_ID_B,
      bumpRequestEpoch: () => undefined,
      clearAuditState: () => undefined,
      clearGlobalBriefState: () => undefined,
      clearVietQrState: () => undefined,
      clearGuidedPayrollState: () => {
        guidedCleared += 1;
      },
      evictStaleGuidedPayroll: evictStaleRunGuidedPayrollQueries,
    });
    expect(guidedCleared).toBe(1);
    expect(qcSwitch.getQueryData(stateKeyA)).toBeUndefined();
    expect(qcSwitch.getQueryData(stateKeyB)).toBeDefined();

    // Purge helper direct test + scope key shape
    expect(hrGuidedPayrollScopeKey(serverUrl, orgSlug)).toEqual([
      'hr',
      'guided-payroll',
      serverUrl,
      orgSlug,
    ]);
    purgeGuidedPayrollQueries(qcSwitch);
    expect(qcSwitch.getQueryData(stateKeyB)).toBeUndefined();

    // Tenant + epoch guard
    expect(
      isTenantCurrent({
        capturedScope: 's1:orgA:u1:owner',
        currentScope: 's1:orgA:u1:owner',
        capturedEpoch: 3,
        currentEpoch: 3,
        isMounted: true,
        isGateUnlocked: true,
      }),
    ).toBe(true);
    expect(
      isTenantCurrent({
        capturedScope: 's1:orgA:u1:owner',
        currentScope: 's1:orgB:u1:owner',
        capturedEpoch: 3,
        currentEpoch: 3,
        isMounted: true,
        isGateUnlocked: true,
      }),
    ).toBe(false);
    expect(
      isTenantCurrent({
        capturedScope: 's1:orgA:u1:owner',
        currentScope: 's1:orgA:u1:owner',
        capturedEpoch: 3,
        currentEpoch: 4,
        isMounted: true,
        isGateUnlocked: true,
      }),
    ).toBe(false);
    expect(
      isTenantCurrent({
        capturedScope: 's1:orgA:u1:owner',
        currentScope: 's1:orgA:u1:owner',
        capturedEpoch: 3,
        currentEpoch: 3,
        isMounted: true,
        isGateUnlocked: false,
      }),
    ).toBe(false);
  });

  it('wires 5-trigger purge, gcTime: 0, biometric gate wrapping, and isTenantCurrent in UI screens', () => {
    const workspaceSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrWorkspaceScreen.tsx'),
      'utf8',
    );
    expect(workspaceSrc).toContain('purgeGuidedPayrollQueries(qc)');
    expect(workspaceSrc).toContain('HR_GUIDED_PAYROLL_QUERY_PREFIX');
    expect(workspaceSrc).toContain('hrGuidedPayrollScopeKey(serverUrl, orgSlug)');

    const opsCmdSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrOpsCommandView.tsx'),
      'utf8',
    );
    expect(opsCmdSrc).toContain('purgeGuidedPayrollQueries(qc)');
    expect(opsCmdSrc).toContain('onOpenGuidedPayroll: handleOpenGuidedPayroll');

    const sectionSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrPayrollCloseSection.tsx'),
      'utf8',
    );
    expect(sectionSrc).toContain('purgeGuidedPayrollQueries(qc)');
    expect(sectionSrc).toContain('isTenantCurrent(');
    expect(sectionSrc).toContain('selectCurrentGuidedPayrollBrief(');
    expect(sectionSrc).toContain('<HrGuidedPayrollWizardCard');
    // Wizard must render strictly AFTER the biometric `!gateUnlocked ? ... : (` gate branch
    const gateLockIdx = sectionSrc.indexOf('{!gateUnlocked ? (');
    const wizardIdx = sectionSrc.indexOf('<HrGuidedPayrollWizardCard');
    expect(gateLockIdx).toBeGreaterThan(-1);
    expect(wizardIdx).toBeGreaterThan(gateLockIdx);
    // Both guided queries must specify gcTime: 0
    const guidedStateBlock = sectionSrc.slice(
      sectionSrc.indexOf('const guidedStateQuery = useQuery'),
      sectionSrc.indexOf('const guidedAiStatusQueryKey = useMemo'),
    );
    expect(guidedStateBlock).toContain('gcTime: 0');
    const guidedAiBlock = sectionSrc.slice(
      sectionSrc.indexOf('const guidedAiStatusQuery = useQuery'),
      sectionSrc.indexOf('const recommended = guidedStateQuery.data?.recommendedStep'),
    );
    expect(guidedAiBlock).toContain('gcTime: 0');
  });
});

describe('Stage 42 S42-4: Ops Pulse Watch Mapping Without Altering HR_OPS_PILLS', () => {
  it('preserves HR_OPS_PILLS exactly and maps both Stage 42 watches to Payroll Close Steps 2 & 3', () => {
    expect(HR_OPS_PILLS).toEqual(['pulse', 'payroll-close', 'recruiting']);
    expect(HR_GUIDED_PAYROLL_WATCH_IDS).toEqual([
      'hr-guided-payroll-ready-to-review',
      'hr-guided-payroll-payslips-unpublished',
    ]);

    expect(actionFeedItemTitleKey('hr-guided-payroll-ready-to-review')).toBe(
      'hr.ops.feed.items.hr-guided-payroll-ready-to-review',
    );
    expect(actionFeedItemTitleKey('hr-guided-payroll-payslips-unpublished')).toBe(
      'hr.ops.feed.items.hr-guided-payroll-payslips-unpublished',
    );

    expect(
      resolveActionFeedNavigation(
        {
          id: 'hr-guided-payroll-ready-to-review',
          href: `/hr/payroll?mode=guided&step=2&runId=${RUN_ID_A}`,
        },
        { canOpenTeam: true },
      ),
    ).toEqual({
      kind: 'in-app-section',
      section: 'payroll-close',
      guidedStep: 2,
      runId: RUN_ID_A,
      buttonLabelKey: 'hr.ops.feed.actions.openGuidedPayrollReview',
    });

    expect(
      resolveActionFeedNavigation(
        {
          id: 'hr-guided-payroll-payslips-unpublished',
          href: `/hr/payroll?mode=guided&step=3&runId=${RUN_ID_A}`,
        },
        { canOpenTeam: false },
      ),
    ).toEqual({
      kind: 'in-app-section',
      section: 'payroll-close',
      guidedStep: 3,
      runId: RUN_ID_A,
      buttonLabelKey: 'hr.ops.feed.actions.openGuidedPayrollPublish',
    });

    // Reject unsafe or malformed hrefs without throwing
    expect(
      extractGuidedPayrollRunIdFromHref('https://evil.example/hr/payroll?runId=' + RUN_ID_A),
    ).toBeNull();
    expect(
      extractGuidedPayrollRunIdFromHref('//evil.example/hr/payroll?runId=' + RUN_ID_A),
    ).toBeNull();
    expect(extractGuidedPayrollRunIdFromHref('/other/path?runId=' + RUN_ID_A)).toBeNull();
    expect(extractGuidedPayrollRunIdFromHref('/hr/payroll?runId=not-a-uuid')).toBeNull();
    expect(extractGuidedPayrollRunIdFromHref(null)).toBeNull();
    expect(extractGuidedPayrollRunIdFromHref(undefined)).toBeNull();

    // Existing payroll watch routing remains unchanged
    expect(
      resolveActionFeedNavigation(
        { id: 'draft-payroll-runs', href: '/hr/payroll' },
        { canOpenTeam: true },
      ),
    ).toEqual({ kind: 'web-only', guidanceKey: 'hr.ops.feed.guidance.payroll' });
  });

  it('preserves payroll_blocking filter on Payroll Close -> Pulse remount and opens new current-month run when only prior runs exist', () => {
    // Remounting HrOpsSelfOnboardingSection with focusSignal > 0 seeds payroll_blocking immediately
    expect(resolveInitialSelfOnboardingFilter('payroll_blocking', 1)).toBe('payroll_blocking');
    expect(resolveInitialSelfOnboardingFilter('pending_review', 2)).toBe('pending_review');
    expect(resolveInitialSelfOnboardingFilter('payroll_blocking', 0)).toBe('all');
    expect(resolveInitialSelfOnboardingFilter(null, 3)).toBe('all');

    const selfOnboardingSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrOpsSelfOnboardingSection.tsx'),
      'utf8',
    );
    expect(selfOnboardingSrc).toContain(
      'resolveInitialSelfOnboardingFilter(focusedFilter, focusSignal)',
    );
    const opsCmdSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrOpsCommandView.tsx'),
      'utf8',
    );
    expect(opsCmdSrc).toContain('onFocusSelfOnboarding: handleFocusSelfOnboarding');
    expect(opsCmdSrc).toContain('onFocusJobPayChange={sectionProps.onFocusJobPayChange}');
    expect(opsCmdSrc).toContain('setSelfOnboardingFocusFilter(null)');
    const payrollCloseSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrPayrollCloseSection.tsx'),
      'utf8',
    );
    expect(payrollCloseSrc).toContain('onFocusScheduledPayChanges');

    // When only a prior approved run exists, selecting NEW_CURRENT_MONTH_RUN_SENTINEL clears effectiveRunId and keeps entity
    const priorApprovedRun = {
      id: RUN_ID_B,
      legalEntityId: LEGAL_ENTITY_ID,
      month: '2026-11',
      status: 'approved',
      currency: 'VND',
      localizationPack: 'vn',
      lines: 2,
      refused: 0,
      totals: {
        gross: '35000000',
        net: '31500000',
        pit: '875000',
        employeeInsurance: '2625000',
        employerInsurance: '5000000',
        unionFee: '700000',
        employerCost: '41200000',
      },
    } as unknown as HrPayrollRunSummary;

    const defaultSel = resolvePayrollCloseSelection({
      runs: [priorApprovedRun],
      selectedRunId: null,
      fallbackMonth: '2026-12',
    });
    expect(defaultSel.showNewCurrentMonthChip).toBe(true);
    expect(defaultSel.effectiveRunId).toBe(RUN_ID_B);
    expect(defaultSel.isNewCurrentMonth).toBe(false);

    const newMonthSel = resolvePayrollCloseSelection({
      runs: [priorApprovedRun],
      selectedRunId: NEW_CURRENT_MONTH_RUN_SENTINEL,
      fallbackMonth: '2026-12',
    });
    expect(newMonthSel.isNewCurrentMonth).toBe(true);
    expect(newMonthSel.selectedRun).toBeNull();
    expect(newMonthSel.effectiveRunId).toBe('');
    expect(newMonthSel.effectiveMonth).toBe('2026-12');
    expect(newMonthSel.effectiveLegalEntityId).toBe(LEGAL_ENTITY_ID);
    expect(newMonthSel.showNewCurrentMonthChip).toBe(true);

    // Once current-month run exists after Sync All, sentinel resolves to that run automatically
    const currentRun: HrPayrollRunSummary = {
      ...priorApprovedRun,
      id: RUN_ID_A,
      month: '2026-12',
      status: 'draft',
    };
    const afterOpenSel = resolvePayrollCloseSelection({
      runs: [currentRun, priorApprovedRun],
      selectedRunId: NEW_CURRENT_MONTH_RUN_SENTINEL,
      fallbackMonth: '2026-12',
      newMonthLegalEntityId: LEGAL_ENTITY_ID,
    });
    expect(afterOpenSel.isNewCurrentMonth).toBe(false);
    expect(afterOpenSel.effectiveRunId).toBe(RUN_ID_A);
    expect(afterOpenSel.showNewCurrentMonthChip).toBe(false);

    // Opened run ID not yet present in `runs` must NEVER fall back to runs[0]
    const pendingOpenSel = resolvePayrollCloseSelection({
      runs: [priorApprovedRun],
      selectedRunId: RUN_ID_A,
      fallbackMonth: '2026-12',
      newMonthLegalEntityId: LEGAL_ENTITY_ID,
      pendingOpenedRunId: RUN_ID_A,
    });
    expect(pendingOpenSel.selectedRun).toBeNull();
    expect(pendingOpenSel.effectiveRunId).toBe('');
    expect(pendingOpenSel.effectiveMonth).toBe('2026-12');
    expect(pendingOpenSel.effectiveLegalEntityId).toBe(LEGAL_ENTITY_ID);

    // Legal-entity awareness: current-month run in entity A must not hide new-month chip for entity B
    const otherEntityId = '00000000-0000-4000-8000-000000042099';
    const otherEntityPriorRun = {
      ...priorApprovedRun,
      id: '00000000-0000-4000-8000-000000042098',
      legalEntityId: otherEntityId,
      month: '2026-11',
    };
    const viewingEntityB = resolvePayrollCloseSelection({
      runs: [currentRun, otherEntityPriorRun],
      selectedRunId: otherEntityPriorRun.id,
      fallbackMonth: '2026-12',
    });
    expect(viewingEntityB.showNewCurrentMonthChip).toBe(true);
    expect(viewingEntityB.effectiveLegalEntityId).toBe(otherEntityId);

    const newMonthEntityB = resolvePayrollCloseSelection({
      runs: [currentRun, otherEntityPriorRun],
      selectedRunId: NEW_CURRENT_MONTH_RUN_SENTINEL,
      fallbackMonth: '2026-12',
      newMonthLegalEntityId: otherEntityId,
    });
    expect(newMonthEntityB.isNewCurrentMonth).toBe(true);
    expect(newMonthEntityB.selectedRun).toBeNull();
    expect(newMonthEntityB.effectiveRunId).toBe('');
    expect(newMonthEntityB.effectiveLegalEntityId).toBe(otherEntityId);
  });
});

describe('Stage 42 S42-4: Hygiene, Zero Contract Imports, minHeight: 48 Primitives, #1210 & i18n Parity', () => {
  const modifiedSrcFiles = [
    'src/screens/hr/HrGuidedPayrollWizardCard.tsx',
    'src/screens/hr/HrPayrollCloseSection.tsx',
    'src/screens/hr/HrOpsPulseSection.tsx',
    'src/screens/hr/HrOpsCommandView.tsx',
    'src/screens/hr/HrWorkspaceScreen.tsx',
    'src/screens/hr/payroll-close-model.ts',
    'src/screens/hr/payroll-close-actions.ts',
    'src/screens/hr/ops-pulse-model.ts',
    'src/screens/hr/i18n-payroll-close.ts',
    'src/screens/hr/i18n-ops-pulse.ts',
  ] as const;

  const uiScreens = [
    'src/screens/hr/HrGuidedPayrollWizardCard.tsx',
    'src/screens/hr/HrPayrollCloseSection.tsx',
    'src/screens/hr/HrOpsPulseSection.tsx',
    'src/screens/hr/HrOpsCommandView.tsx',
    'src/screens/hr/HrWorkspaceScreen.tsx',
  ] as const;

  it('enforces SPDX headers, zero @ludy/kernel-contract/@ludy/l10n-vn imports, zero dashes/console/UUIDs/storage APIs, and #1210 Vy-only rule', () => {
    for (const rel of modifiedSrcFiles) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), rel).toBe(true);
      expect(src, rel).not.toMatch(/@ludy\/kernel-contract|@ludy\/l10n-vn/);
      expect(src, rel).not.toMatch(/[\u2014\u2013]/);
      expect(src, rel).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(src, rel).not.toMatch(/\bBuffer\b/);
      expect(src, rel).not.toMatch(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      );
      expect(src, rel).not.toMatch(
        /AsyncStorage|localStorage|sessionStorage|expo-secure-store|expo-file-system|WebView|Linking\.openURL/,
      );
      expect(src, rel).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|Ly assistant|chatbot/i);
    }

    const wizardSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrGuidedPayrollWizardCard.tsx'),
      'utf8',
    );
    expect(wizardSrc).not.toMatch(/format(?:Hr)?Money\([^)]*['"]VND['"]/);
  });

  it('uses shared minHeight: 48 primitives exclusively (zero raw Pressable/TouchableOpacity/TouchableHighlight)', () => {
    const partsSrc = readFileSync(join(MOBILE_ROOT, 'src/ui/parts.tsx'), 'utf8');
    expect(partsSrc).toContain('minHeight: 48');

    for (const rel of uiScreens) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src, `${rel} must use shared minHeight: 48 primitives`).not.toMatch(
        /<Pressable\b|<TouchableOpacity\b|<TouchableHighlight\b/,
      );
    }
  });

  it('maintains exact vi/en key and placeholder parity across Stage 42 i18n dictionaries', () => {
    for (const [name, dict] of [
      ['HR_PAYROLL_CLOSE_MESSAGES', HR_PAYROLL_CLOSE_MESSAGES],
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
        expect(viVal, `${name}.vi.${key}`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|Ly assistant|chatbot/i);
        expect(enVal, `${name}.en.${key}`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|Ly assistant|chatbot/i);
      }
    }

    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');
    expect(tVi('hr.payrollClose.guided.step1.syncAllBtn')).toBe('Đồng bộ tất cả (1 chạm)');
    expect(tEn('hr.payrollClose.guided.step1.syncAllBtn')).toBe('Sync All (1-Tap)');
    expect(tVi('hr.payrollClose.guided.step3.approveBtn')).toBe('Duyệt bảng lương bằng MFA (1 chạm)');
    expect(tEn('hr.payrollClose.guided.step3.approveBtn')).toBe('Approve Payroll with MFA (1-Tap)');
  });
});
