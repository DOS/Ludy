// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 38A S38A-4 (#9864): mobile multi-branch shifts, cross-branch floater
// filtering, proactive Art. 109 rest & Art. 107 OT cap warnings, salary-free manager branch
// coverage vs biometric-gated owner VND labor cost, i18n parity, and contract Zod sync.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import {
  loadHrBranchGapsSummary,
  loadHrOwnerBranchLaborCost,
  loadHrSalaryFreeBranchSummary,
} from '../src/screens/hr/branch-coverage-actions.ts';
import {
  branchCoverageTone,
  buildBranchGapsInput,
  buildBranchSummaryInput,
  canViewOwnerBranchLaborCost,
  classifyBranchCoverageError,
  createBranchCostGate,
  currentBranchCoverageWindow,
  extractOwnerBranchLaborCost,
  formatBranchCoveragePct,
  formatBranchDecimalHours,
  formatBranchLaborVnd,
  HR_OPS_BRANCH_COST_QUERY_PREFIX,
  hrOpsBranchCostQueryKey,
  hrOpsBranchGapsQueryKey,
  hrOpsBranchSummaryQueryKey,
  hrTeamBranchGapsQueryKey,
  hrTeamBranchSummaryQueryKey,
  purgeOpsBranchCostQueries,
  toSalaryFreeBranchSummary,
  type HrBranchSummaryResult,
  type HrShiftCoverageBranchGapsResult,
} from '../src/screens/hr/branch-coverage-model.ts';
import { HR_OPS_PULSE_MESSAGES } from '../src/screens/hr/i18n-ops-pulse.ts';
import { HR_SHIFTS_MESSAGES } from '../src/screens/hr/i18n-shifts.ts';
import { HR_TEAM_MESSAGES } from '../src/screens/hr/i18n-team.ts';
import { loadHrSelfOpenSlots } from '../src/screens/hr/shifts-actions.ts';
import {
  buildOpenSlotsListInput,
  countOpenSlotsByBranchFilter,
  detectAdjacentShortRestConflict,
  filterOpenSlotsByBranch,
  formatOtCapWarning,
  formatShiftBranchBadge,
  hasCriticalOtCapWarning,
  hasMultiBranchOpenSlots,
  HR_OT_CAP_WARNING_CODES,
  OPEN_SLOT_BRANCH_FILTERS,
  otCapWarningMessageKey,
  otCapWarningTone,
  resolveSwapBranchBadge,
  type HrSelfShiftOpenSlotView,
  type HrShiftAssignmentView,
  type HrShiftOtCapWarning,
  type HrShiftSwapView,
} from '../src/screens/hr/shifts-model.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface MultiBranchContractExports {
  HR_OT_CAP_WARNING_CODES: readonly string[];
  zHrSelfShiftOpenSlotList: ContractSchema;
  zHrBranchSummaryGet: ContractSchema;
  zHrShiftCoverageBranchGapsAsk: ContractSchema;
}

interface PackageManifest {
  exports?: Record<string, string | { default?: string; import?: string }>;
  main?: string;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const LE_ID = '00000000-0000-4000-8000-000000009861';
const LOC_Q1_ID = '00000000-0000-4000-8000-000000009862';
const LOC_Q7_ID = '00000000-0000-4000-8000-000000009863';
const DEPT_ID = '00000000-0000-4000-8000-000000009864';
const EMP_ID = '00000000-0000-4000-8000-000000009865';
const PEER_ID = '00000000-0000-4000-8000-000000009866';
const TEMPLATE_ID = '00000000-0000-4000-8000-000000009867';
const ASSIGN_1_ID = '00000000-0000-4000-8000-000000009868';
const ASSIGN_2_ID = '00000000-0000-4000-8000-000000009869';
const SLOT_1_ID = '00000000-0000-4000-8000-000000009870';
const SLOT_2_ID = '00000000-0000-4000-8000-000000009871';
const SWAP_1_ID = '00000000-0000-4000-8000-000000009872';
const TARGET_1_ID = '00000000-0000-4000-8000-000000009873';
const MGR_USER_ID = '00000000-0000-4000-8000-000000009874';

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

async function loadContract(): Promise<MultiBranchContractExports> {
  const url = resolvePackageEntry('packages/kernel-contract');
  return (await import(/* @vite-ignore */ url)) as MultiBranchContractExports;
}

function makeAssignment(overrides: Partial<HrShiftAssignmentView> = {}): HrShiftAssignmentView {
  return {
    id: ASSIGN_1_ID,
    legalEntityId: LE_ID,
    employeeId: EMP_ID,
    employeeName: 'Nguyen Van An',
    departmentId: DEPT_ID,
    departmentName: 'Operations',
    workLocationId: LOC_Q1_ID,
    workLocationCode: 'CN-Q1',
    workLocationName: 'Chi nhanh Quan 1',
    shiftTemplateId: TEMPLATE_ID,
    shiftCode: 'CA-SANG',
    shiftName: 'Morning Shift',
    startMinute: 480,
    endMinute: 960,
    breakMinutes: 60,
    graceLateMinutes: 15,
    graceEarlyMinutes: 15,
    crossesMidnight: false,
    workDate: '2026-12-21',
    note: null,
    publishStatus: 'published',
    publishedAt: '2026-12-18T10:00:00Z',
    updatedAt: '2026-12-18T10:00:00Z',
    ...overrides,
  };
}

function makeOpenSlot(overrides: Partial<HrSelfShiftOpenSlotView> = {}): HrSelfShiftOpenSlotView {
  return {
    id: SLOT_1_ID,
    legalEntityId: LE_ID,
    departmentId: DEPT_ID,
    departmentName: 'Operations',
    workLocationId: LOC_Q1_ID,
    workLocationCode: 'CN-Q1',
    workLocationName: 'Chi nhanh Quan 1',
    crossBranchAllowed: true,
    isCrossBranch: false,
    shiftTemplateId: TEMPLATE_ID,
    shiftCode: 'CA-CHIEU',
    shiftName: 'Afternoon Shift',
    startMinute: 840,
    endMinute: 1320,
    breakMinutes: 30,
    crossesMidnight: false,
    workDate: '2026-12-22',
    slotsNeeded: 2,
    remainingSlots: 1,
    status: 'open',
    note: null,
    claimId: null,
    claimStatus: null,
    claimNote: null,
    eligible: true,
    ineligibleReason: null,
    ...overrides,
  };
}

function makeSwap(overrides: Partial<HrShiftSwapView> = {}): HrShiftSwapView {
  return {
    id: SWAP_1_ID,
    legalEntityId: LE_ID,
    requesterEmployeeId: EMP_ID,
    requesterName: 'Nguyen Van An',
    targetEmployeeId: PEER_ID,
    targetName: 'Tran Thi Binh',
    requesterAssignmentId: ASSIGN_1_ID,
    requesterShiftCode: 'CA-SANG',
    requesterShiftName: 'Morning Shift',
    targetAssignmentId: null,
    targetShiftCode: null,
    targetShiftName: null,
    departmentId: DEPT_ID,
    departmentName: 'Operations',
    workDate: '2026-12-21',
    reason: null,
    status: 'pending',
    decidedBy: null,
    decidedAt: null,
    decisionNote: null,
    createdAt: '2026-12-18T10:00:00Z',
    updatedAt: '2026-12-18T10:00:00Z',
    ...overrides,
  };
}

function makeRawBranchSummary(includesLaborCost: boolean): HrBranchSummaryResult {
  const q1Cost = includesLaborCost
    ? {
        estimatedNormalCostVnd: '18500000',
        estimatedOvertimeCostVnd: '2250000',
        estimatedTotalLaborCostVnd: '20750000',
        overtimeMultiplierRules: [
          {
            dayType: 'weekday' as const,
            multiplierPercent: 150,
            ruleId: 'overtime_multiples.normal_day',
            status: 'commentary' as const,
          },
        ],
        employeesWithWageRateCount: 12,
        employeesMissingWageRateCount: 1,
      }
    : undefined;

  const q7Cost = includesLaborCost
    ? {
        estimatedNormalCostVnd: '12000000',
        estimatedOvertimeCostVnd: '1500000',
        estimatedTotalLaborCostVnd: '13500000',
        overtimeMultiplierRules: [
          {
            dayType: 'weekend' as const,
            multiplierPercent: 200,
            ruleId: 'overtime_multiples.weekly_rest_day',
            status: 'commentary' as const,
          },
        ],
        employeesWithWageRateCount: 8,
        employeesMissingWageRateCount: 0,
      }
    : undefined;

  const totalCost = includesLaborCost
    ? {
        estimatedNormalCostVnd: '30500000',
        estimatedOvertimeCostVnd: '3750000',
        estimatedTotalLaborCostVnd: '34250000',
        overtimeMultiplierRules: [
          {
            dayType: 'weekday' as const,
            multiplierPercent: 150,
            ruleId: 'overtime_multiples.normal_day',
            status: 'commentary' as const,
          },
          {
            dayType: 'weekend' as const,
            multiplierPercent: 200,
            ruleId: 'overtime_multiples.weekly_rest_day',
            status: 'commentary' as const,
          },
          {
            dayType: 'holiday' as const,
            multiplierPercent: 300,
            ruleId: 'overtime_multiples.holiday',
            status: 'commentary' as const,
          },
        ],
        employeesWithWageRateCount: 20,
        employeesMissingWageRateCount: 1,
      }
    : undefined;

  return {
    legalEntityId: LE_ID,
    dateFrom: '2026-12-21',
    dateTo: '2026-12-27',
    includesLaborCost,
    branches: [
      {
        workLocationId: LOC_Q1_ID,
        workLocationCode: 'CN-Q1',
        workLocationName: 'Chi nhanh Quan 1',
        managerUserId: MGR_USER_ID,
        scheduledShifts: 38,
        targetHeadcountTotal: 40,
        coveragePercent: 95,
        understaffedCount: 1,
        criticalUnderstaffedCount: 0,
        workedHours: '304.00',
        lateCount: 2,
        earlyLeaveCount: 1,
        missingCheckoutCount: 0,
        outOfZoneCount: 0,
        overtimeHours: '14.50',
        otCapAlertCount: 1,
        floaterHoursLent: '8.00',
        floaterHoursBorrowed: '4.00',
        ...(q1Cost ? { laborCost: q1Cost } : {}),
      },
      {
        workLocationId: LOC_Q7_ID,
        workLocationCode: 'CN-Q7',
        workLocationName: 'Chi nhanh Quan 7',
        managerUserId: MGR_USER_ID,
        scheduledShifts: 21,
        targetHeadcountTotal: 28,
        coveragePercent: 75,
        understaffedCount: 3,
        criticalUnderstaffedCount: 2,
        workedHours: '168.00',
        lateCount: 1,
        earlyLeaveCount: 0,
        missingCheckoutCount: 1,
        outOfZoneCount: 0,
        overtimeHours: '10.00',
        otCapAlertCount: 1,
        floaterHoursLent: '4.00',
        floaterHoursBorrowed: '8.00',
        ...(q7Cost ? { laborCost: q7Cost } : {}),
      },
    ],
    totals: {
      scheduledShifts: 59,
      targetHeadcountTotal: 68,
      coveragePercent: 86.76,
      understaffedCount: 4,
      criticalUnderstaffedCount: 2,
      workedHours: '472.00',
      lateCount: 3,
      earlyLeaveCount: 1,
      missingCheckoutCount: 1,
      outOfZoneCount: 0,
      overtimeHours: '24.50',
      otCapAlertCount: 2,
      floaterHoursLent: '12.00',
      floaterHoursBorrowed: '12.00',
      ...(totalCost ? { laborCost: totalCost } : {}),
    },
  };
}

function makeBranchGapsResult(): HrShiftCoverageBranchGapsResult {
  return {
    legalEntityId: LE_ID,
    dateFrom: '2026-12-21',
    dateTo: '2026-12-27',
    criticalCount: 1,
    warnCount: 1,
    totalGaps: 2,
    manageableLocationIds: [LOC_Q1_ID, LOC_Q7_ID],
    gaps: [
      {
        targetId: TARGET_1_ID,
        workLocationId: LOC_Q7_ID,
        workLocationCode: 'CN-Q7',
        workLocationName: 'Chi nhanh Quan 7',
        departmentId: DEPT_ID,
        departmentName: 'Operations',
        shiftTemplateId: TEMPLATE_ID,
        shiftCode: 'CA-CHIEU',
        shiftName: 'Afternoon Shift',
        workDate: '2026-12-22',
        dayOfWeek: 2,
        assignedCount: 1,
        minHeadcount: 2,
        targetHeadcount: 3,
        shortfallMin: 1,
        shortfallTarget: 2,
        severity: 'critical',
        candidates: [],
      },
    ],
  };
}

describe('multi-branch shifts & cross-branch floater models (#9864)', () => {
  it('formats branch badges cleanly and returns null when no branch is configured (zero-clutter default)', () => {
    expect(
      formatShiftBranchBadge({
        workLocationCode: 'CN-Q1',
        workLocationName: 'Chi nhanh Quan 1',
      }),
    ).toBe('CN-Q1 · Chi nhanh Quan 1');
    expect(
      formatShiftBranchBadge({
        workLocationCode: 'CN-Q1',
        workLocationName: 'cn-q1',
      }),
    ).toBe('cn-q1');
    expect(formatShiftBranchBadge({ workLocationCode: null, workLocationName: 'Quan 7' })).toBe(
      'Quan 7',
    );
    expect(formatShiftBranchBadge({ workLocationCode: 'CN-Q7', workLocationName: '' })).toBe(
      'CN-Q7',
    );
    expect(formatShiftBranchBadge({ workLocationCode: null, workLocationName: null })).toBeNull();
    expect(formatShiftBranchBadge({})).toBeNull();
  });

  it('resolves swap branch badge from matching assignment and stays null without branch metadata', () => {
    const q1Assignment = makeAssignment({ id: ASSIGN_1_ID });
    const unconfiguredAssignment = makeAssignment({
      id: ASSIGN_2_ID,
      workLocationId: null,
      workLocationCode: null,
      workLocationName: null,
    });
    const swapWithBranch = makeSwap({ requesterAssignmentId: ASSIGN_1_ID });
    const swapWithoutBranch = makeSwap({ requesterAssignmentId: ASSIGN_2_ID });

    expect(resolveSwapBranchBadge(swapWithBranch, [q1Assignment, unconfiguredAssignment])).toBe(
      'CN-Q1 · Chi nhanh Quan 1',
    );
    expect(
      resolveSwapBranchBadge(swapWithoutBranch, [q1Assignment, unconfiguredAssignment]),
    ).toBeNull();
  });

  it('filters cross-branch floater open shifts accurately and hides filter bar on single-location orgs', () => {
    const singleLocationSlot = makeOpenSlot({
      id: SLOT_1_ID,
      workLocationId: null,
      workLocationCode: null,
      workLocationName: null,
      isCrossBranch: false,
    });
    expect(hasMultiBranchOpenSlots([singleLocationSlot])).toBe(false);

    // Single configured branch with no cross-branch slots also hides the filter bar.
    const homeSlot = makeOpenSlot({ id: SLOT_1_ID, isCrossBranch: false });
    expect(hasMultiBranchOpenSlots([homeSlot])).toBe(false);

    // Two distinct branches trigger the filter bar even without cross-branch flag.
    const secondBranchHomeSlot = makeOpenSlot({
      id: SLOT_2_ID,
      workLocationId: LOC_Q7_ID,
      workLocationCode: 'CN-Q7',
      workLocationName: 'Chi nhanh Quan 7',
      isCrossBranch: false,
    });
    expect(hasMultiBranchOpenSlots([homeSlot, secondBranchHomeSlot])).toBe(true);

    const crossBranchSlot = makeOpenSlot({
      id: SLOT_2_ID,
      workLocationId: LOC_Q7_ID,
      workLocationCode: 'CN-Q7',
      workLocationName: 'Chi nhanh Quan 7',
      isCrossBranch: true,
    });
    const allSlots = [homeSlot, crossBranchSlot];

    expect(OPEN_SLOT_BRANCH_FILTERS).toEqual(['all', 'home', 'cross_branch']);
    expect(hasMultiBranchOpenSlots(allSlots)).toBe(true);
    expect(countOpenSlotsByBranchFilter(allSlots)).toEqual({
      all: 2,
      home: 1,
      cross_branch: 1,
    });
    expect(filterOpenSlotsByBranch(allSlots, 'all').map((s) => s.id)).toEqual([
      SLOT_1_ID,
      SLOT_2_ID,
    ]);
    expect(filterOpenSlotsByBranch(allSlots, 'home').map((s) => s.id)).toEqual([SLOT_1_ID]);
    expect(filterOpenSlotsByBranch(allSlots, 'cross_branch').map((s) => s.id)).toEqual([SLOT_2_ID]);
  });

  it('detects Art. 109 (< 12h) adjacent rest conflicts across same-day and cross-midnight shifts', () => {
    const nightShift = makeAssignment({
      id: ASSIGN_1_ID,
      workDate: '2026-12-21',
      shiftCode: 'CA-DEM',
      shiftName: 'Night Shift',
      startMinute: 22 * 60,
      endMinute: 6 * 60,
      crossesMidnight: true,
    });

    // Next morning at 14:00 is only 8h after 06:00 -> conflict!
    const shortRest = detectAdjacentShortRestConflict(
      {
        workDate: '2026-12-22',
        startMinute: 14 * 60,
        endMinute: 22 * 60,
        crossesMidnight: false,
      },
      [nightShift],
    );
    expect(shortRest).toEqual({
      gapMinutes: 480,
      gapHours: '8',
      conflictingShiftCode: 'CA-DEM',
      conflictingShiftName: 'Night Shift',
      conflictingWorkDate: '2026-12-21',
    });

    // 11h 59m (719 min) is strictly < 12h and must truncate to '11.9', never round up to '12'.
    const elevenFiftyNine = detectAdjacentShortRestConflict(
      {
        workDate: '2026-12-22',
        startMinute: 17 * 60 + 59,
        endMinute: 22 * 60,
        crossesMidnight: false,
      },
      [nightShift],
    );
    expect(elevenFiftyNine).toEqual({
      gapMinutes: 719,
      gapHours: '11.9',
      conflictingShiftCode: 'CA-DEM',
      conflictingShiftName: 'Night Shift',
      conflictingWorkDate: '2026-12-21',
    });

    // Next day at 18:00 is exactly 12h after 06:00 -> compliant!
    const exact12h = detectAdjacentShortRestConflict(
      {
        workDate: '2026-12-22',
        startMinute: 18 * 60,
        endMinute: 22 * 60,
        crossesMidnight: false,
      },
      [nightShift],
    );
    expect(exact12h).toBeNull();

    // Draft assignments do not trigger published-roster conflict, and self exclusion works.
    expect(
      detectAdjacentShortRestConflict(
        {
          workDate: '2026-12-21',
          startMinute: 22 * 60,
          endMinute: 6 * 60,
          crossesMidnight: true,
          excludeAssignmentId: ASSIGN_1_ID,
        },
        [nightShift],
      ),
    ).toBeNull();
  });

  it('maps and formats all 5 Art. 107 OT cap warning codes in both vi and en', () => {
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');

    const warnings: HrShiftOtCapWarning[] = [
      {
        code: 'daily_combined_12h_exceeded',
        severity: 'critical',
        actualHours: '13.50',
        limitHours: '12',
        percentOfCap: 112.5,
        ruleRef: 'Art. 107(2)(b)',
      },
      {
        code: 'monthly_ot_near_cap',
        severity: 'warn',
        actualHours: '34.00',
        limitHours: '40',
        percentOfCap: 85,
        ruleRef: 'Art. 107(2)(b)',
      },
      {
        code: 'monthly_ot_exceeded',
        severity: 'critical',
        actualHours: '42.00',
        limitHours: '40',
        percentOfCap: 105,
        ruleRef: 'Art. 107(2)(b)',
      },
      {
        code: 'annual_ot_near_cap',
        severity: 'warn',
        actualHours: '170.00',
        limitHours: '200',
        percentOfCap: 85,
        ruleRef: 'Art. 107(2)',
      },
      {
        code: 'annual_ot_exceeded',
        severity: 'critical',
        actualHours: '208.00',
        limitHours: '200',
        percentOfCap: 104,
        ruleRef: 'Art. 107(2)',
      },
    ];

    expect(hasCriticalOtCapWarning(warnings)).toBe(true);
    expect(hasCriticalOtCapWarning([warnings[1]!])).toBe(false);
    expect(hasCriticalOtCapWarning([])).toBe(false);

    for (const warning of warnings) {
      expect(HR_OT_CAP_WARNING_CODES).toContain(warning.code);
      expect(otCapWarningMessageKey(warning.code)).toBe(`hr.shifts.warnings.ot.${warning.code}`);
      expect(otCapWarningTone(warning.severity)).toBe(
        warning.severity === 'critical' ? 'danger' : 'warn',
      );
      const viText = formatOtCapWarning(warning, tVi);
      const enText = formatOtCapWarning(warning, tEn);
      expect(viText).toContain(warning.actualHours);
      expect(enText).toContain(warning.actualHours);
      expect(viText).not.toMatch(/\{|\}/);
      expect(enText).not.toMatch(/\{|\}/);
    }
  });
});

describe('salary-free manager vs biometric-gated owner branch coverage (#9864)', () => {
  it('strips all VND laborCost and includesLaborCost fields in toSalaryFreeBranchSummary', () => {
    const rawWithCost = makeRawBranchSummary(true);
    const salaryFree = toSalaryFreeBranchSummary(rawWithCost);

    expect(salaryFree.branches).toHaveLength(2);
    expect(salaryFree.totals.coveragePercent).toBe(86.76);
    expect(salaryFree.totals.understaffedCount).toBe(4);
    expect(salaryFree.totals.criticalUnderstaffedCount).toBe(2);
    expect(salaryFree.totals.otCapAlertCount).toBe(2);
    expect(salaryFree.totals.floaterHoursBorrowed).toBe('12.00');
    expect(salaryFree.totals.floaterHoursLent).toBe('12.00');

    const serialized = JSON.stringify(salaryFree);
    expect(serialized).not.toContain('laborCost');
    expect(serialized).not.toContain('includesLaborCost');
    expect(serialized).not.toContain('estimatedTotalLaborCostVnd');
    expect(serialized).not.toContain('34250000');
    expect(serialized).not.toContain('20750000');
  });

  it('extracts owner-only VND labor cost strictly for owner/admin and refuses non-admin roles', () => {
    const rawWithCost = makeRawBranchSummary(true);
    const rawNoCost = makeRawBranchSummary(false);

    expect(canViewOwnerBranchLaborCost('owner')).toBe(true);
    expect(canViewOwnerBranchLaborCost('admin')).toBe(true);
    expect(canViewOwnerBranchLaborCost('member')).toBe(false);
    expect(canViewOwnerBranchLaborCost('viewer')).toBe(false);

    expect(extractOwnerBranchLaborCost(rawWithCost, 'member')).toBeNull();
    expect(extractOwnerBranchLaborCost(rawWithCost, 'viewer')).toBeNull();
    expect(extractOwnerBranchLaborCost(rawNoCost, 'owner')).toBeNull();

    const ownerCost = extractOwnerBranchLaborCost(rawWithCost, 'owner');
    expect(ownerCost).not.toBeNull();
    expect(ownerCost?.totals.estimatedTotalLaborCostVnd).toBe('34250000');
    expect(ownerCost?.totals.employeesMissingWageRateCount).toBe(1);
    expect(ownerCost?.branches).toHaveLength(2);
    expect(formatBranchLaborVnd(ownerCost?.totals.estimatedTotalLaborCostVnd, 'vi')).toBe(
      '34.250.000 ₫',
    );
    expect(formatBranchLaborVnd(ownerCost?.totals.estimatedTotalLaborCostVnd, 'en')).toBe(
      '34,250,000 ₫',
    );
  });

  it('enforces biometric lock and purges cached ops-branch-cost queries on hide/background/tab-leave/org-switch', async () => {
    const qc = new QueryClient();
    const costKey = hrOpsBranchCostQueryKey(
      'https://ludy.test',
      'acme',
      'user-1',
      '2026-12-21',
      '2026-12-27',
    );
    const summaryKey = hrOpsBranchSummaryQueryKey(
      'https://ludy.test',
      'acme',
      'user-1',
      '2026-12-21',
      '2026-12-27',
    );

    const authenticate = vi.fn(async () => true);
    const level = vi.fn(async () => 'biometric' as const);
    const gate = createBranchCostGate({
      authenticate,
      level,
      purgeQueries: () => purgeOpsBranchCostQueries(qc),
      isScopeActive: () => true,
    });

    expect(gate.snapshot().status).toBe('locked');

    const unlocked = await gate.unlock('https://ludy.test:acme:user-1:owner', 'Unlock');
    expect(unlocked).toEqual({ ok: true });
    expect(gate.snapshot().status).toBe('unlocked');

    // Populate both salary-free summary and biometric-gated cost cache entries.
    qc.setQueryData(summaryKey, toSalaryFreeBranchSummary(makeRawBranchSummary(true)));
    qc.setQueryData(costKey, extractOwnerBranchLaborCost(makeRawBranchSummary(true), 'owner'));
    expect(qc.getQueryData(costKey)).toBeDefined();

    // Backgrounding must immediately lock and purge only the sensitive cost prefix.
    gate.syncContext({
      scopeKey: 'https://ludy.test:acme:user-1:owner',
      isActiveTab: true,
      isAppActive: false,
      isBackgrounded: true,
      isSessionActive: true,
    });
    expect(gate.snapshot().status).toBe('locked');
    expect(gate.snapshot().lockReason).toBe('app-background');
    expect(qc.getQueryData(costKey)).toBeUndefined();
    expect(qc.getQueryData(summaryKey)).toBeDefined();
    expect(HR_OPS_BRANCH_COST_QUERY_PREFIX).toEqual(['hr', 'ops-branch-cost']);

    // Re-unlock, then verify org switch purges again.
    await gate.unlock('https://ludy.test:acme:user-1:owner', 'Unlock');
    qc.setQueryData(costKey, extractOwnerBranchLaborCost(makeRawBranchSummary(true), 'owner'));
    gate.syncContext({
      scopeKey: 'https://ludy.test:other-org:user-1:owner',
      isActiveTab: true,
      isAppActive: true,
      isBackgrounded: false,
      isSessionActive: true,
    });
    expect(gate.snapshot().status).toBe('locked');
    expect(gate.snapshot().lockReason).toBe('org-switch');
    expect(qc.getQueryData(costKey)).toBeUndefined();
  });

  it('routes RPC actions safely, blocks non-admin cost calls before network, and handles offline/rate-limit errors', async () => {
    const summarySpy = vi.fn(async () => makeRawBranchSummary(true));
    const branchGapsSpy = vi.fn(async () => makeBranchGapsResult());
    const openSlotsSpy = vi.fn(async () => ({
      employeeId: EMP_ID,
      legalEntityId: LE_ID,
      departmentId: DEPT_ID,
      weekStart: '2026-12-21',
      weekEnd: '2026-12-27',
      slots: [makeOpenSlot()],
    }));

    const client = {
      hr: {
        workLocations: { summary: summarySpy },
        shifts: { coverage: { branchGaps: branchGapsSpy } },
        self: { shifts: { openSlots: { list: openSlotsSpy } } },
      },
    } as unknown as LudyClient;

    // Salary-free loader strips VND cost even when server returned it.
    const freeRes = await loadHrSalaryFreeBranchSummary(
      { client, isOffline: false },
      { dateFrom: '2026-12-21', dateTo: '2026-12-27' },
    );
    expect(freeRes.ok).toBe(true);
    if (freeRes.ok) {
      expect(JSON.stringify(freeRes.value)).not.toContain('laborCost');
    }

    // Non-admin caller is blocked before touching the RPC client.
    summarySpy.mockClear();
    const memberCost = await loadHrOwnerBranchLaborCost(
      { client, isOffline: false },
      { dateFrom: '2026-12-21', dateTo: '2026-12-27' },
      'member',
    );
    expect(memberCost).toEqual({ ok: false, reason: 'forbidden' });
    expect(summarySpy).not.toHaveBeenCalled();

    // Owner caller succeeds and receives formatted decimal VND fields.
    const ownerCost = await loadHrOwnerBranchLaborCost(
      { client, isOffline: false },
      { dateFrom: '2026-12-21', dateTo: '2026-12-27' },
      'owner',
    );
    expect(ownerCost.ok).toBe(true);
    if (ownerCost.ok) {
      expect(ownerCost.value?.totals.estimatedTotalLaborCostVnd).toBe('34250000');
    }

    // Branch gaps summary always sends lightweight includeCandidates: false.
    const gapsRes = await loadHrBranchGapsSummary(
      { client, isOffline: false },
      { dateFrom: '2026-12-21', dateTo: '2026-12-27', departmentId: DEPT_ID },
    );
    expect(gapsRes.ok).toBe(true);
    expect(branchGapsSpy).toHaveBeenCalledWith({
      departmentId: DEPT_ID,
      dateFrom: '2026-12-21',
      dateTo: '2026-12-27',
      includeCandidates: false,
    });

    // Open slots loader supports optional workLocationId.
    await loadHrSelfOpenSlots(
      { client, isOffline: false },
      { weekStart: '2026-12-21', workLocationId: LOC_Q7_ID },
    );
    expect(openSlotsSpy).toHaveBeenCalledWith({
      weekStart: '2026-12-21',
      workLocationId: LOC_Q7_ID,
    });

    // Offline guard & error classification.
    expect(await loadHrSalaryFreeBranchSummary({ client, isOffline: true })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(classifyBranchCoverageError({ status: 429, code: 'RATE_LIMITED' }).reason).toBe(
      'rate-limited',
    );
  });

  it('formats coverage percentages, decimal hours, tones, windows, and org-scoped query keys cleanly', () => {
    expect(formatBranchCoveragePct(86.76, 'vi')).toBe('86,8%');
    expect(formatBranchCoveragePct(86.76, 'en')).toBe('86.8%');
    expect(formatBranchCoveragePct(100, 'vi')).toBe('100%');
    expect(formatBranchDecimalHours('12.50', 'vi')).toBe('12,5');
    expect(formatBranchDecimalHours('12.50', 'en')).toBe('12.5');
    expect(
      branchCoverageTone({
        coveragePercent: 100,
        criticalUnderstaffedCount: 0,
        understaffedCount: 0,
      }),
    ).toBe('success');
    expect(
      branchCoverageTone({
        coveragePercent: 90,
        criticalUnderstaffedCount: 0,
        understaffedCount: 1,
      }),
    ).toBe('warn');
    expect(
      branchCoverageTone({
        coveragePercent: 90,
        criticalUnderstaffedCount: 1,
        understaffedCount: 1,
      }),
    ).toBe('danger');
    // Missing summary totals (coveragePercent: null) must not force a false-positive danger badge.
    expect(
      branchCoverageTone({
        coveragePercent: null,
        criticalUnderstaffedCount: 0,
        understaffedCount: 1,
      }),
    ).toBe('warn');
    expect(
      branchCoverageTone({
        coveragePercent: null,
        criticalUnderstaffedCount: 0,
        understaffedCount: 0,
      }),
    ).toBe('success');
    expect(
      branchCoverageTone({
        coveragePercent: null,
        criticalUnderstaffedCount: 1,
        understaffedCount: 1,
      }),
    ).toBe('danger');

    const window = currentBranchCoverageWindow(new Date('2026-12-21T03:00:00Z'));
    expect(window).toEqual({ dateFrom: '2026-12-21', dateTo: '2026-12-27' });

    expect(
      hrTeamBranchSummaryQueryKey('https://a.test', 'org-a', 'u1', '2026-12-21', '2026-12-27'),
    ).not.toEqual(
      hrTeamBranchSummaryQueryKey('https://a.test', 'org-b', 'u1', '2026-12-21', '2026-12-27'),
    );
    expect(
      hrTeamBranchGapsQueryKey('https://a.test', 'org-a', 'u1', '2026-12-21', '2026-12-27', ''),
    ).toEqual([
      'hr',
      'team-branch-gaps',
      'https://a.test',
      'org-a',
      'u1',
      '2026-12-21',
      '2026-12-27',
      '',
    ]);
    expect(
      hrOpsBranchGapsQueryKey('https://a.test', 'org-a', 'u1', '2026-12-21', '2026-12-27'),
    ).toEqual([
      'hr',
      'ops-branch-gaps',
      'https://a.test',
      'org-a',
      'u1',
      '2026-12-21',
      '2026-12-27',
    ]);
  });
});

describe('contract Zod sync, i18n parity, and mobile hygiene (#9864)', () => {
  it('validates built RPC payloads and OT cap warning codes against @ludy/kernel-contract', async () => {
    const contract = await loadContract();

    expect([...HR_OT_CAP_WARNING_CODES].sort()).toEqual(
      [...contract.HR_OT_CAP_WARNING_CODES].sort(),
    );
    expect(
      contract.zHrSelfShiftOpenSlotList.safeParse(
        buildOpenSlotsListInput('2026-12-21', LOC_Q7_ID),
      ).success,
    ).toBe(true);
    expect(
      contract.zHrBranchSummaryGet.safeParse(
        buildBranchSummaryInput({
          legalEntityId: LE_ID,
          workLocationId: LOC_Q1_ID,
          dateFrom: '2026-12-21',
          dateTo: '2026-12-27',
        }),
      ).success,
    ).toBe(true);
    expect(
      contract.zHrShiftCoverageBranchGapsAsk.safeParse(
        buildBranchGapsInput({
          legalEntityId: LE_ID,
          departmentId: DEPT_ID,
          dateFrom: '2026-12-21',
          dateTo: '2026-12-27',
          includeCandidates: false,
        }),
      ).success,
    ).toBe(true);
  });

  it('enforces exact vi/en parity, salary-free manager UI, biometric owner cost gating, and mobile hygiene', () => {
    for (const bundle of [HR_SHIFTS_MESSAGES, HR_TEAM_MESSAGES, HR_OPS_PULSE_MESSAGES]) {
      const viKeys = Object.keys(bundle.vi).sort();
      const enKeys = Object.keys(bundle.en).sort();
      expect(enKeys).toEqual(viKeys);
      for (const key of viKeys) {
        const viVal = (bundle.vi as Record<string, string>)[key] ?? '';
        const enVal = (bundle.en as Record<string, string>)[key] ?? '';
        expect(viVal.trim(), `vi.${key}`).not.toBe('');
        expect(enVal.trim(), `en.${key}`).not.toBe('');
        expect(enVal.match(/\{\w+\}/g)?.sort() ?? [], key).toEqual(
          viVal.match(/\{\w+\}/g)?.sort() ?? [],
        );
        expect(viVal, `vi.${key}`).not.toMatch(/[\u2014\u2013]/);
        expect(enVal, `en.${key}`).not.toMatch(/[\u2014\u2013]/);
        expect(viVal, `vi.${key}`).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly|Ask Ly/i);
        expect(enVal, `en.${key}`).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly|Ask Ly/i);
      }
    }

    // Manager console MUST NEVER import or render VND/salary/laborCost fields.
    const teamSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrTeamConsoleView.tsx'),
      'utf8',
    );
    expect(teamSrc).toContain('loadHrSalaryFreeBranchSummary');
    expect(teamSrc).not.toMatch(
      /laborCost|loadHrOwnerBranchLaborCost|extractOwnerBranchLaborCost|formatBranchLaborVnd|estimatedTotalLaborCostVnd/,
    );

    // Owner ops pulse MUST gate VND labor cost behind biometric lock + QueryClient purge.
    const opsPulseSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrOpsPulseSection.tsx'),
      'utf8',
    );
    expect(opsPulseSrc).toContain('createBranchCostGate');
    expect(opsPulseSrc).toContain('purgeOpsBranchCostQueries');
    expect(opsPulseSrc).toContain('loadHrOwnerBranchLaborCost');

    const opsCmdSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrOpsCommandView.tsx'),
      'utf8',
    );
    expect(opsCmdSrc).toContain('purgeOpsBranchCostQueries');

    const workspaceSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrWorkspaceScreen.tsx'),
      'utf8',
    );
    expect(workspaceSrc).toContain('purgeOpsBranchCostQueries');

    for (const rel of [
      'src/screens/hr/branch-coverage-model.ts',
      'src/screens/hr/branch-coverage-actions.ts',
      'src/screens/hr/shifts-model.ts',
      'src/screens/hr/shifts-actions.ts',
      'src/screens/hr/HrShiftsView.tsx',
      'src/screens/hr/HrTeamConsoleView.tsx',
      'src/screens/hr/HrOpsCommandView.tsx',
      'src/screens/hr/HrOpsPulseSection.tsx',
      'src/screens/hr/HrWorkspaceScreen.tsx',
      'src/screens/hr/i18n-shifts.ts',
      'src/screens/hr/i18n-team.ts',
      'src/screens/hr/i18n-ops-pulse.ts',
    ]) {
      const content = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      const firstLine = content.split('\n', 1)[0] ?? '';
      const codeOnly = content
        .split('\n')
        .filter((line) => !line.trim().startsWith('//'))
        .join('\n');

      expect(firstLine, rel).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(content, rel).not.toMatch(/[\u2014\u2013]/);
      expect(codeOnly, rel).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly|Ask Ly/i);
      expect(content, rel).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(content, rel).not.toMatch(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      );
      expect(codeOnly, rel).not.toMatch(/@ludy\/kernel-contract|@ludy\/l10n-vn/);
      expect(codeOnly, rel).not.toMatch(
        /AsyncStorage|async-storage|localStorage|sessionStorage|expo-secure-store|expo-file-system|WebView|Linking\.openURL/,
      );
    }
  });
});
