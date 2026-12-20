// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39A Slice 5 (S39A-5, #10363): Mobile cross-channel security & compliance suite covering:
//   - Single-location zero-setup hiding (0 branches hides Branch Payroll Cost card; unused self card hides cleanly)
//   - Strict branch-manager salary isolation (HrTeamConsoleView zero salary queries/fields; member/viewer 0 RPCs)
//   - Biometric / payroll-close cache purge across all 5 triggers + stale-run eviction + static wiring
//   - AI-off parity (llmCost: 0 deterministic checks) & strict Vy-only #1210 compliance
//   - Cross-channel Vy Ops Pulse & native push deep-link routing for chuyen-can-near-miss & branch-cost-spike
//   - Strict vi/en i18n parity, full Vietnamese diacritics, zero em/en dashes, and pinned mobile hygiene
import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import { parseNativePushRoute } from '../src/push/deep-link.ts';
import { resolveHrDeepLinkTarget } from '../src/screens/hr/attendance-ext-model.ts';
import { HR_ATTENDANCE_PAY_MESSAGES } from '../src/screens/hr/i18n-attendance-pay.ts';
import { HR_OPS_PULSE_MESSAGES } from '../src/screens/hr/i18n-ops-pulse.ts';
import {
  actionFeedBriefMessageKey,
  actionFeedItemTitleKey,
  canOpenHrOpsSubTab,
  resolveActionFeedNavigation,
} from '../src/screens/hr/ops-pulse-model.ts';
import {
  loadHrAttendancePayPreview,
  loadHrBranchPayrollCost,
} from '../src/screens/hr/payroll-close-actions.ts';
import {
  canAccessPayrollClose,
  createPayrollCloseGate,
  deterministicCheckTone,
  evictStaleRunAttendancePayQueries,
  formatDeterministicCheckSummary,
  HR_ATTENDANCE_PAY_QUERY_PREFIX,
  HR_BRANCH_PAYROLL_COST_QUERY_PREFIX,
  HR_PAYROLL_CLOSE_QUERY_PREFIX,
  HR_PAYROLL_VIETQR_QUERY_PREFIX,
  hrAttendancePayPreviewQueryKey,
  hrBranchPayrollCostQueryKey,
  hrSelfAttendancePayScopeKey,
  purgePayrollCloseQueries,
  resolveAttendancePayReadiness,
  shouldShowBranchPayrollCostCard,
  shouldShowSelfAttendancePayCard,
  type HrAttendancePayPreviewResult,
  type HrBranchPayrollCostResult,
  type HrSelfAttendancePayResult,
} from '../src/screens/hr/payroll-close-model.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const MOBILE_SRC = join(MOBILE_ROOT, 'src');

const LE_ID = '00000000-0000-4000-8000-000000039501';
const RUN_ID_1 = '00000000-0000-4000-8000-000000039502';
const RUN_ID_2 = '00000000-0000-4000-8000-000000039503';
const EMP_ID = '00000000-0000-4000-8000-000000039504';
const BRANCH_A_ID = '00000000-0000-4000-8000-000000039511';
const BRANCH_B_ID = '00000000-0000-4000-8000-000000039512';

const STAGE_39A_MOBILE_FILES = [
  'src/screens/hr/HrBranchPayrollCostCard.tsx',
  'src/screens/hr/HrSelfAttendancePayCard.tsx',
  'src/screens/hr/HrPayrollCloseSection.tsx',
  'src/screens/hr/HrOpsCommandView.tsx',
  'src/screens/hr/HrAttendanceView.tsx',
  'src/screens/hr/HrWorkspaceScreen.tsx',
  'src/screens/hr/payroll-close-model.ts',
  'src/screens/hr/payroll-close-actions.ts',
  'src/screens/hr/i18n-attendance-pay.ts',
  'src/screens/hr/i18n-ops-pulse.ts',
  'src/screens/hr/ops-pulse-model.ts',
] as const;

const PINNED_MOBILE_DEPENDENCIES = [
  '@ludy/client',
  '@tanstack/react-query',
  'expo',
  'expo-audio',
  'expo-crypto',
  'expo-file-system',
  'expo-local-authentication',
  'expo-secure-store',
  'expo-web-browser',
  'react',
  'react-native',
] as const;

const PINNED_MOBILE_DEV_DEPENDENCIES = ['@types/react'] as const;

const VI_DIACRITIC_RE = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
const ASCII_STRIPPED_VI_RE =
  /\b(chuyen can|phu cap|an trua|chi nhanh|bang luong|ky luong|nhan vien|quan ly|mien thue|chiu thue|ngay cong|dieu dong)\b/i;

function stripJsComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/gm, '$1');
}

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      files.push(...collectSourceFiles(full));
    } else if (full.endsWith('.ts') || full.endsWith('.tsx')) {
      files.push(full);
    }
  }
  return files;
}

function extractPlaceholders(text: string): string[] {
  return [...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!))].sort();
}

function makeBranchCost(overrides?: Partial<HrBranchPayrollCostResult>): HrBranchPayrollCostResult {
  return {
    legalEntityId: LE_ID,
    runId: RUN_ID_1,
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
        employeeCount: 6,
        grossVnd: '90000000',
        employerBhxhVnd: '15750000',
        employerBhytVnd: '2700000',
        employerBhtnVnd: '900000',
        employerUnionVnd: '1800000',
        overtimeVnd: '2000000',
        attendanceBonusVnd: '3000000',
        perDayAllowanceVnd: '4800000',
        netVnd: '78000000',
        employerCostVnd: '111150000',
        floaterHoursLent: '8',
        floaterHoursBorrowed: '0',
        floaterCostLentVnd: '1500000',
        floaterCostBorrowedVnd: '0',
        netFloaterCostVnd: '-1500000',
        allocationMethod: 'hours_weighted',
        priorMonthEmployerCostVnd: '90000000',
        momDeltaVnd: '21150000',
        momDeltaPct: '23.50',
      },
    ],
    floaterTransfers: [
      {
        fromWorkLocationId: BRANCH_A_ID,
        fromWorkLocationCode: 'Q1',
        fromWorkLocationName: 'Chi nhánh Quận 1',
        toWorkLocationId: BRANCH_B_ID,
        toWorkLocationCode: 'Q7',
        toWorkLocationName: 'Chi nhánh Quận 7',
        floaterEmployeeCount: 1,
        hours: '8',
        costVnd: '1500000',
      },
    ],
    totals: {
      employeeCount: 6,
      grossVnd: '90000000',
      employerBhxhVnd: '15750000',
      employerBhytVnd: '2700000',
      employerBhtnVnd: '900000',
      employerUnionVnd: '1800000',
      overtimeVnd: '2000000',
      attendanceBonusVnd: '3000000',
      perDayAllowanceVnd: '4800000',
      netVnd: '78000000',
      employerCostVnd: '111150000',
      floaterHoursLent: '8',
      floaterHoursBorrowed: '8',
      floaterCostLentVnd: '1500000',
      floaterCostBorrowedVnd: '1500000',
      runGrossVnd: '90000000',
      runNetVnd: '78000000',
      runEmployerCostVnd: '111150000',
      reconciliationDriftVnd: '0',
    },
    priorMonth: {
      month: '2026-11',
      runId: null,
      employerCostVnd: '90000000',
      momDeltaVnd: '21150000',
      momDeltaPct: '23.50',
    },
    deterministicChecks: [
      {
        code: 'branch_labor_cost_spike',
        severity: 'warn',
        count: 1,
        aliases: ['B1'],
        summaryVi: 'Chi nhánh B1 tăng 23,50% chi phí lương so với tháng trước.',
        summaryEn: 'Branch B1 employer payroll cost increased 23.50% MoM.',
        llmCost: 0,
      },
    ],
    ...overrides,
  };
}

function makePreview(overrides?: Partial<HrAttendancePayPreviewResult>): HrAttendancePayPreviewResult {
  return {
    runId: RUN_ID_1,
    legalEntityId: LE_ID,
    month: '2026-12',
    runStatus: 'draft',
    standardWorkingDays: '26',
    llmCost: 0,
    rows: [],
    totals: {
      employeeCount: 6,
      qualifiedCount: 5,
      forfeitedCount: 1,
      nearMissCount: 1,
      manualOverrideCount: 0,
      mealPitCapExceededCount: 1,
      changedLineCount: 2,
      computedAttendanceBonusTotal: '2500000',
      currentAttendanceBonusTotal: '0',
      attendanceBonusDiffTotal: '2500000',
      computedPerDayAllowanceTotal: '4800000',
      computedPerDayTaxExemptTotal: '4700000',
      computedPerDayTaxableTotal: '100000',
      currentPerDayAllowanceTotal: '0',
      perDayAllowanceDiffTotal: '4800000',
    },
    deterministicChecks: [
      {
        code: 'chuyen_can_near_miss',
        severity: 'warn',
        count: 1,
        aliases: ['E2'],
        summaryVi: '1 nhân sự sát ngưỡng mất thưởng chuyên cần (E2).',
        summaryEn: '1 employee near-miss on attendance bonus (E2).',
        llmCost: 0,
      },
    ],
    ...overrides,
  };
}

function makeSelfPay(overrides?: Partial<HrSelfAttendancePayResult>): HrSelfAttendancePayResult {
  return {
    month: '2026-12',
    asOfDate: '2026-12-20',
    employeeId: EMP_ID,
    legalEntityId: LE_ID,
    metrics: {
      standardDays: '26',
      workedDays: '18',
      paidLeaveDays: '0',
      unpaidLeaveDays: '0',
      lateCount: 0,
      earlyLeaveCount: 0,
      missingCheckoutCount: 0,
    },
    attendanceBonus: null,
    perWorkedDayAllowances: [],
    perWorkedDayTotals: {
      accruedTotal: '0',
      taxExemptTotal: '0',
      taxableTotal: '0',
      mealCapMonthlyLimit: '1200000',
      mealAccruedAmount: '0',
      mealTaxExemptUsed: '0',
      mealCapRemaining: '1200000',
      mealCapExceeded: false,
    },
    ...overrides,
  };
}

describe('HR Stage 39A S39A-5 Mobile cross-channel security & compliance verification (#10363)', () => {
  it('enforces single-location zero-setup hiding (0 branches hides Branch Payroll Cost UI cleanly)', () => {
    expect(shouldShowBranchPayrollCostCard(null)).toBe(false);
    expect(shouldShowBranchPayrollCostCard(undefined)).toBe(false);
    expect(
      shouldShowBranchPayrollCostCard(
        makeBranchCost({ hasBranches: false, branches: [], floaterTransfers: [] }),
      ),
    ).toBe(false);
    expect(
      shouldShowBranchPayrollCostCard(makeBranchCost({ hasBranches: true, runId: null, branches: [] })),
    ).toBe(false);
    expect(shouldShowBranchPayrollCostCard(makeBranchCost({ hasBranches: true }))).toBe(true);

    // Self-service card hides when neither attendance bonus nor per-worked-day allowance is active
    expect(shouldShowSelfAttendancePayCard(null)).toBe(false);
    expect(shouldShowSelfAttendancePayCard(undefined)).toBe(false);
    expect(shouldShowSelfAttendancePayCard(makeSelfPay())).toBe(false);

    const cardSrc = readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrBranchPayrollCostCard.tsx'), 'utf8');
    expect(cardSrc).toContain('shouldShowBranchPayrollCostCard');
    expect(cardSrc).toContain('canAccessPayrollClose');
  });

  it('enforces strict branch-manager zero-salary isolation across HrTeamConsoleView and payroll-close actions', async () => {
    // 1. Static isolation on HrTeamConsoleView (branch manager surface)
    const teamSrc = stripJsComments(
      readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrTeamConsoleView.tsx'), 'utf8'),
    );
    expect(teamSrc).not.toMatch(
      /branchCost|branch_cost|attendancePay|attendance_pay|loadHrBranchPayrollCost|loadHrAttendancePayPreview|HrBranchPayrollCostCard|HR_BRANCH_PAYROLL_COST_QUERY_PREFIX|HR_ATTENDANCE_PAY_QUERY_PREFIX|employerCostVnd|attendanceBonusVnd|perDayAllowanceVnd|netFloaterCostVnd|grossVnd|netVnd|baseWage|base_wage|hourlyRate|hourly_rate|laborCost/i,
    );

    // 2. Role & biometric-gate enforcement: member and viewer cannot access HR Ops or Payroll Close
    expect(canAccessPayrollClose('member')).toBe(false);
    expect(canAccessPayrollClose('viewer')).toBe(false);
    expect(canOpenHrOpsSubTab('member')).toBe(false);
    expect(canOpenHrOpsSubTab('viewer')).toBe(false);

    const branchCostGet = vi.fn().mockResolvedValue(makeBranchCost());
    const attendancePreview = vi.fn().mockResolvedValue(makePreview());
    const client = {
      hr: {
        payroll: {
          branchCost: { get: branchCostGet },
          attendancePay: { preview: attendancePreview },
        },
      },
    } as unknown as LudyClient;

    // Even with an unlocked gate, branch manager (member) and viewer receive forbidden with 0 RPC calls
    const unlockedDeps = { client, isGateUnlocked: () => true };
    for (const role of ['member', 'viewer'] as const) {
      expect(await loadHrBranchPayrollCost(unlockedDeps, { month: '2026-12' }, role)).toEqual({
        ok: false,
        reason: 'forbidden',
      });
      expect(await loadHrAttendancePayPreview(unlockedDeps, RUN_ID_1, role)).toEqual({
        ok: false,
        reason: 'forbidden',
      });
    }
    // Locked biometric gate blocks even owner/admin with 0 RPC calls
    const lockedDeps = { client, isGateUnlocked: () => false };
    expect(await loadHrBranchPayrollCost(lockedDeps, { month: '2026-12' }, 'owner')).toEqual({
      ok: false,
      reason: 'biometric-locked',
    });
    expect(await loadHrAttendancePayPreview(lockedDeps, RUN_ID_1, 'admin')).toEqual({
      ok: false,
      reason: 'biometric-locked',
    });
    expect(branchCostGet).not.toHaveBeenCalled();
    expect(attendancePreview).not.toHaveBeenCalled();
  });

  it('purges payroll-close, VietQR, branch-cost, and attendance-pay caches across all 5 gate triggers and evicts stale runs', async () => {
    const qc = new QueryClient();
    const cancelSpy = vi.spyOn(qc, 'cancelQueries');
    const removeSpy = vi.spyOn(qc, 'removeQueries');

    const closeKey = [...HR_PAYROLL_CLOSE_QUERY_PREFIX, 'https://ludy.test', 'hoa-mai', 'u1', RUN_ID_1] as const;
    const vietQrKey = [...HR_PAYROLL_VIETQR_QUERY_PREFIX, 'https://ludy.test', 'hoa-mai', 'u1', RUN_ID_1] as const;
    const branchKey = hrBranchPayrollCostQueryKey(
      'https://ludy.test',
      'hoa-mai',
      'u1',
      RUN_ID_1,
      '2026-12',
      LE_ID,
      'vi',
    );
    const previewKey = hrAttendancePayPreviewQueryKey('https://ludy.test', 'hoa-mai', 'u1', RUN_ID_1);

    const seedAll = () => {
      qc.setQueryData(closeKey, { ok: true });
      qc.setQueryData(vietQrKey, { items: [] });
      qc.setQueryData(branchKey, makeBranchCost());
      qc.setQueryData(previewKey, makePreview());
    };

    const expectAllPurged = () => {
      expect(qc.getQueryData(closeKey)).toBeUndefined();
      expect(qc.getQueryData(vietQrKey)).toBeUndefined();
      expect(qc.getQueryData(branchKey)).toBeUndefined();
      expect(qc.getQueryData(previewKey)).toBeUndefined();
    };

    const gate = createPayrollCloseGate({
      authenticate: vi.fn().mockResolvedValue(true),
      level: vi.fn().mockResolvedValue('biometric'),
      purgeQueries: () => purgePayrollCloseQueries(qc),
      isScopeActive: () => true,
    });

    // Trigger 1: user-hide
    await gate.unlock('scope-1', 'Unlock');
    seedAll();
    gate.lock('user-hide');
    expectAllPurged();
    expect(cancelSpy).toHaveBeenCalledWith({ queryKey: HR_PAYROLL_CLOSE_QUERY_PREFIX });
    expect(cancelSpy).toHaveBeenCalledWith({ queryKey: HR_PAYROLL_VIETQR_QUERY_PREFIX });
    expect(cancelSpy).toHaveBeenCalledWith({ queryKey: HR_BRANCH_PAYROLL_COST_QUERY_PREFIX });
    expect(cancelSpy).toHaveBeenCalledWith({ queryKey: HR_ATTENDANCE_PAY_QUERY_PREFIX });
    expect(removeSpy).toHaveBeenCalledWith({ queryKey: HR_PAYROLL_CLOSE_QUERY_PREFIX });
    expect(removeSpy).toHaveBeenCalledWith({ queryKey: HR_PAYROLL_VIETQR_QUERY_PREFIX });
    expect(removeSpy).toHaveBeenCalledWith({ queryKey: HR_BRANCH_PAYROLL_COST_QUERY_PREFIX });
    expect(removeSpy).toHaveBeenCalledWith({ queryKey: HR_ATTENDANCE_PAY_QUERY_PREFIX });

    // Trigger 2: tab-leave
    await gate.unlock('scope-1', 'Unlock');
    seedAll();
    gate.syncContext({
      scopeKey: 'scope-1',
      isActiveTab: false,
      isAppActive: true,
      isBackgrounded: false,
      isSessionActive: true,
    });
    expect(gate.snapshot().lockReason).toBe('tab-leave');
    expectAllPurged();

    // Trigger 3: app-background
    await gate.unlock('scope-1', 'Unlock');
    seedAll();
    gate.syncContext({
      scopeKey: 'scope-1',
      isActiveTab: true,
      isAppActive: false,
      isBackgrounded: true,
      isSessionActive: true,
    });
    expect(gate.snapshot().lockReason).toBe('app-background');
    expectAllPurged();

    // Trigger 4: org-switch
    await gate.unlock('scope-1', 'Unlock');
    seedAll();
    gate.syncContext({
      scopeKey: 'scope-2',
      isActiveTab: true,
      isAppActive: true,
      isBackgrounded: false,
      isSessionActive: true,
    });
    expect(gate.snapshot().lockReason).toBe('org-switch');
    expectAllPurged();

    // Trigger 5: session-inactive
    await gate.unlock('scope-2', 'Unlock');
    seedAll();
    gate.syncContext({
      scopeKey: 'scope-2',
      isActiveTab: true,
      isAppActive: true,
      isBackgrounded: false,
      isSessionActive: false,
    });
    expect(gate.snapshot().lockReason).toBe('session-inactive');
    expectAllPurged();

    // Stale-run eviction deletes RUN_ID_1 without touching RUN_ID_2
    const branchKey2 = hrBranchPayrollCostQueryKey(
      'https://ludy.test',
      'hoa-mai',
      'u1',
      RUN_ID_2,
      '2026-11',
      LE_ID,
      'vi',
    );
    const previewKey2 = hrAttendancePayPreviewQueryKey('https://ludy.test', 'hoa-mai', 'u1', RUN_ID_2);
    qc.setQueryData(branchKey, makeBranchCost({ runId: RUN_ID_1 }));
    qc.setQueryData(previewKey, makePreview({ runId: RUN_ID_1 }));
    qc.setQueryData(branchKey2, makeBranchCost({ runId: RUN_ID_2, month: '2026-11' }));
    qc.setQueryData(previewKey2, makePreview({ runId: RUN_ID_2, month: '2026-11' }));

    evictStaleRunAttendancePayQueries(qc, RUN_ID_2);
    expect(qc.getQueryData(branchKey)).toBeUndefined();
    expect(qc.getQueryData(previewKey)).toBeUndefined();
    expect(qc.getQueryData(branchKey2)).toBeDefined();
    expect(qc.getQueryData(previewKey2)).toBeDefined();

    // Static wiring checks on HrWorkspaceScreen, HrPayrollCloseSection, and HrOpsCommandView
    const workspaceSrc = readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrWorkspaceScreen.tsx'), 'utf8');
    expect(workspaceSrc).toContain('purgePayrollCloseQueries(qc)');
    expect(workspaceSrc).toContain('HR_BRANCH_PAYROLL_COST_QUERY_PREFIX');
    expect(workspaceSrc).toContain('HR_ATTENDANCE_PAY_QUERY_PREFIX');
    expect(workspaceSrc).toContain('hrSelfAttendancePayScopeKey(serverUrl, orgSlug)');
    expect(hrSelfAttendancePayScopeKey('https://ludy.test', 'hoa-mai')).toEqual([
      'hr',
      'self-attendance-pay',
      'https://ludy.test',
      'hoa-mai',
    ]);

    const closeSectionSrc = readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrPayrollCloseSection.tsx'), 'utf8');
    expect(closeSectionSrc).toContain('gcTime: 0');
    expect(closeSectionSrc).toContain('purgePayrollCloseQueries(qc)');
    expect(closeSectionSrc).toContain('evictStaleRunAttendancePayQueries');

    const opsViewSrc = readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrOpsCommandView.tsx'), 'utf8');
    expect(opsViewSrc).toContain('purgePayrollCloseQueries(qc)');
  });

  it('proves AI-off parity (llmCost: 0) and strict Vy-only #1210 compliance across Stage 39A mobile surfaces', () => {
    const draftReadiness = resolveAttendancePayReadiness(makePreview({ runStatus: 'draft' }));
    expect(draftReadiness.status).toBe('pending_sync');
    expect(draftReadiness.checks.every((c) => c.llmCost === 0)).toBe(true);
    expect(deterministicCheckTone('warn')).toBe('warn');
    expect(deterministicCheckTone('critical')).toBe('danger');
    expect(formatDeterministicCheckSummary(draftReadiness.checks[0]!, 'vi')).toContain('E2');
    expect(formatDeterministicCheckSummary(draftReadiness.checks[0]!, 'en')).toContain('E2');

    // Approved/frozen runs never advertise pending_sync mutation state
    const approvedReadiness = resolveAttendancePayReadiness(
      makePreview({
        runStatus: 'approved',
        totals: { ...makePreview().totals, nearMissCount: 0, mealPitCapExceededCount: 0 },
        deterministicChecks: [],
      }),
    );
    expect(approvedReadiness.isDraftRun).toBe(false);
    expect(approvedReadiness.status).toBe('synced');

    const forbiddenCoworkerChatRe =
      /Hỏi Ly|Ask Ly|trợ lý Ly|assistant Ly|Ly assistant|Cộng sự nhân sự Ly|chatbot|coworker-chat-drawer|coworkerChatSwitcher/i;
    const forbiddenStorageRe =
      /\b(AsyncStorage|localStorage|sessionStorage|indexedDB|MMKV|expo-sqlite|SQLite|expo-secure-store|expo-file-system|WebView)\b|Linking\.openURL|console\.(log|info|warn|error|debug|trace)/i;

    for (const rel of STAGE_39A_MOBILE_FILES) {
      const raw = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      const code = stripJsComments(raw);
      expect(raw.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), `${rel} SPDX header`).toBe(true);
      expect(code, `${rel} forbidden coworker chat framing (#1210)`).not.toMatch(forbiddenCoworkerChatRe);
      expect(code, `${rel} forbidden storage/WebView/console call`).not.toMatch(forbiddenStorageRe);
      expect(raw, `${rel} must not contain Unicode em/en dashes`).not.toMatch(/[\u2014\u2013]/);
    }
  });

  it('routes chuyen-can-near-miss and branch-cost-spike Ops Pulse items and native payroll deep links safely', () => {
    expect(actionFeedItemTitleKey('chuyen-can-near-miss')).toBe('hr.ops.feed.items.chuyen-can-near-miss');
    expect(actionFeedItemTitleKey('branch-cost-spike')).toBe('hr.ops.feed.items.branch-cost-spike');
    expect(actionFeedBriefMessageKey('chuyenCanNearMiss')).toBe('hr.ops.feed.brief.chuyenCanNearMiss');
    expect(actionFeedBriefMessageKey('branchCostSpike')).toBe('hr.ops.feed.brief.branchCostSpike');

    expect(
      resolveActionFeedNavigation(
        { id: 'chuyen-can-near-miss', category: 'chuyen_can_near_miss', href: '/hr/payroll' },
        { canOpenTeam: true },
      ),
    ).toEqual({
      kind: 'web-only',
      guidanceKey: 'hr.ops.feed.guidance.payroll',
    });

    expect(
      resolveActionFeedNavigation(
        { id: 'branch-cost-spike', category: 'branch_cost_spike', href: '/hr/payroll' },
        { canOpenTeam: true },
      ),
    ).toEqual({
      kind: 'web-only',
      guidanceKey: 'hr.ops.feed.guidance.payroll',
    });

    const payrollRoute = parseNativePushRoute({ path: '/hoa-mai/hr/payroll' });
    expect(payrollRoute).toEqual({
      kind: 'hr',
      orgSlug: 'hoa-mai',
      tab: 'payslips',
    });

    // Traversal and external scheme injection rejected
    expect(parseNativePushRoute({ path: '/hoa-mai/hr/../payroll?tab=branch_cost' })).toBeNull();
    expect(parseNativePushRoute({ path: 'https://evil.example/hoa-mai/hr/payroll' })).toBeNull();

    if (payrollRoute?.kind !== 'hr') {
      throw new Error('Expected parsed HR payroll deep-link route');
    }
    // Cross-org mismatch and viewer both fail closed
    expect(
      resolveHrDeepLinkTarget({
        route: payrollRoute,
        activeOrgSlug: 'other-org',
        canOpenAttendance: true,
        canOpenTeam: true,
      }),
    ).toBeNull();
    expect(
      resolveHrDeepLinkTarget({
        route: payrollRoute,
        activeOrgSlug: 'hoa-mai',
        canOpenAttendance: false,
        canOpenTeam: false,
      }),
    ).toBeNull();
  });

  it('enforces strict vi/en i18n parity, full Vietnamese diacritics, zero em/en dashes, and pinned mobile hygiene', () => {
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');

    const attViKeys = Object.keys(HR_ATTENDANCE_PAY_MESSAGES.vi).sort();
    const attEnKeys = Object.keys(HR_ATTENDANCE_PAY_MESSAGES.en).sort();
    expect(attViKeys).toEqual(attEnKeys);
    expect(attViKeys.length).toBeGreaterThan(0);

    const opsS39aKeys = [
      'hr.ops.feed.items.chuyen-can-near-miss',
      'hr.ops.feed.items.branch-cost-spike',
      'hr.ops.feed.brief.chuyenCanNearMiss',
      'hr.ops.feed.brief.branchCostSpike',
    ] as const;

    const entries: Array<{ key: string; viVal: string; enVal: string }> = [
      ...attViKeys.map((key) => ({
        key,
        viVal: HR_ATTENDANCE_PAY_MESSAGES.vi[key as keyof typeof HR_ATTENDANCE_PAY_MESSAGES.vi],
        enVal: HR_ATTENDANCE_PAY_MESSAGES.en[key as keyof typeof HR_ATTENDANCE_PAY_MESSAGES.en],
      })),
      ...opsS39aKeys.map((key) => ({
        key,
        viVal: HR_OPS_PULSE_MESSAGES.vi[key],
        enVal: HR_OPS_PULSE_MESSAGES.en[key],
      })),
    ];

    let withDiacritics = 0;
    for (const { key, viVal, enVal } of entries) {
      expect(viVal.trim().length, `${key} vi non-empty`).toBeGreaterThan(0);
      expect(enVal.trim().length, `${key} en non-empty`).toBeGreaterThan(0);
      expect(extractPlaceholders(viVal), `${key} placeholder parity`).toEqual(extractPlaceholders(enVal));
      expect(viVal, `${key} vi no em/en dash`).not.toMatch(/[\u2014\u2013]/);
      expect(enVal, `${key} en no em/en dash`).not.toMatch(/[\u2014\u2013]/);
      expect(viVal, `${key} vi full diacritics`).not.toMatch(ASCII_STRIPPED_VI_RE);
      expect(viVal, `${key} vi no Hoi Ly/chatbot (#1210)`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|chatbot/i);
      expect(enVal, `${key} en no Ask Ly/chatbot (#1210)`).not.toMatch(/Hỏi Ly|Ask Ly|assistant Ly|Ly assistant|chatbot/i);
      if (VI_DIACRITIC_RE.test(viVal)) {
        withDiacritics += 1;
      }
    }

    expect(tVi('hr.ops.feed.items.chuyen-can-near-miss')).toBe(
      HR_OPS_PULSE_MESSAGES.vi['hr.ops.feed.items.chuyen-can-near-miss'],
    );
    expect(tEn('hr.ops.feed.items.branch-cost-spike')).toBe(
      HR_OPS_PULSE_MESSAGES.en['hr.ops.feed.items.branch-cost-spike'],
    );
    expect(withDiacritics / entries.length).toBeGreaterThanOrEqual(0.95);

    // Pinned mobile dependencies & zero server-package imports across apps/mobile/src/**
    const pkg = JSON.parse(readFileSync(join(MOBILE_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual([...PINNED_MOBILE_DEPENDENCIES].sort());
    expect(Object.keys(pkg.devDependencies ?? {}).sort()).toEqual([...PINNED_MOBILE_DEV_DEPENDENCIES].sort());

    const forbiddenPackageImportRe = /from\s+['"]@ludy\/(kernel-contract|l10n-vn)['"]/;
    for (const file of collectSourceFiles(MOBILE_SRC)) {
      const src = readFileSync(file, 'utf8');
      expect(src, `${file} must not import @ludy/kernel-contract or @ludy/l10n-vn`).not.toMatch(
        forbiddenPackageImportRe,
      );
    }
  });
});
