// SPDX-License-Identifier: AGPL-3.0-only
// Stage 38A S38A-5 (#9865): Mobile cross-channel regression suite covering:
//   - Zero-setup single-location defaults (hidden multi-branch filter & coverage cards when 0 branches)
//   - Vy-only Q&A compliance across all Stage 38A mobile views and i18n bundles (zero "Hoi Ly" / coworker chat drawers)
//   - Salary-free HrTeamConsoleView vs biometric owner-only VND HrOpsPulseSection + cache-purge lifecycle
//   - Art. 109 < 12h rest guard & Art. 107 OT cap warning formatting
//   - vi/en i18n parity and mobile hygiene (zero @ludy/kernel-contract / @ludy/l10n-vn imports in apps/mobile/src/)
import type { LudyClient } from '@ludy/client';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import {
  loadHrBranchGapsSummary,
  loadHrOwnerBranchLaborCost,
  loadHrSalaryFreeBranchSummary,
} from '../src/screens/hr/branch-coverage-actions.ts';
import {
  HR_OPS_BRANCH_COST_QUERY_PREFIX,
  branchCoverageTone,
  canViewOwnerBranchLaborCost,
  createBranchCostGate,
  extractOwnerBranchLaborCost,
  purgeOpsBranchCostQueries,
  toSalaryFreeBranchSummary,
  type HrBranchSummaryResult,
} from '../src/screens/hr/branch-coverage-model.ts';
import { HR_OPS_PULSE_MESSAGES } from '../src/screens/hr/i18n-ops-pulse.ts';
import { HR_SHIFTS_MESSAGES } from '../src/screens/hr/i18n-shifts.ts';
import { HR_TEAM_MESSAGES } from '../src/screens/hr/i18n-team.ts';
import { actionFeedItemTitleKey } from '../src/screens/hr/ops-pulse-model.ts';
import {
  HR_OT_CAP_WARNING_CODES,
  detectAdjacentShortRestConflict,
  filterOpenSlotsByBranch,
  formatOtCapWarning,
  formatShiftBranchBadge,
  hasCriticalOtCapWarning,
  hasMultiBranchOpenSlots,
  otCapWarningMessageKey,
  otCapWarningTone,
  type HrSelfShiftOpenSlotView,
  type HrShiftAssignmentView,
} from '../src/screens/hr/shifts-model.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const MOBILE_SRC = join(MOBILE_ROOT, 'src');
const HR_DIR = join(MOBILE_SRC, 'screens', 'hr');

function readHrFile(fileName: string): string {
  return readFileSync(join(HR_DIR, fileName), 'utf8');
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

function makeSampleSummary(withLaborCost: boolean): HrBranchSummaryResult {
  const laborCost = {
    estimatedNormalCostVnd: '18500000',
    estimatedOvertimeCostVnd: '3200000',
    estimatedTotalLaborCostVnd: '21700000',
    overtimeMultiplierRules: [
      { dayType: 'weekday' as const, multiplierPercent: 150, ruleId: 'overtime_multiples.normal_day', status: 'commentary' as const },
    ],
    employeesWithWageRateCount: 6,
    employeesMissingWageRateCount: 0,
  };
  return {
    legalEntityId: 'le-1',
    dateFrom: '2027-07-05',
    dateTo: '2027-07-11',
    includesLaborCost: withLaborCost,
    branches: [
      {
        workLocationId: 'loc-q1',
        workLocationCode: 'CN-Q1',
        workLocationName: 'Chi nhanh Quan 1',
        managerUserId: 'mgr-q1',
        scheduledShifts: 14,
        targetHeadcountTotal: 16,
        coveragePercent: 87.5,
        understaffedCount: 2,
        criticalUnderstaffedCount: 1,
        workedHours: '112.00',
        lateCount: 1,
        earlyLeaveCount: 0,
        missingCheckoutCount: 0,
        outOfZoneCount: 0,
        overtimeHours: '8.00',
        otCapAlertCount: 1,
        floaterHoursLent: '0.00',
        floaterHoursBorrowed: '8.00',
        ...(withLaborCost ? { laborCost } : {}),
      },
    ],
    totals: {
      scheduledShifts: 14,
      targetHeadcountTotal: 16,
      coveragePercent: 87.5,
      understaffedCount: 2,
      criticalUnderstaffedCount: 1,
      workedHours: '112.00',
      lateCount: 1,
      earlyLeaveCount: 0,
      missingCheckoutCount: 0,
      outOfZoneCount: 0,
      overtimeHours: '8.00',
      otCapAlertCount: 1,
      floaterHoursLent: '0.00',
      floaterHoursBorrowed: '8.00',
      ...(withLaborCost ? { laborCost } : {}),
    },
  };
}

function makeOpenSlot(overrides: Partial<HrSelfShiftOpenSlotView>): HrSelfShiftOpenSlotView {
  return {
    id: 'slot-1',
    legalEntityId: 'le-1',
    departmentId: null,
    departmentName: null,
    workLocationId: null,
    workLocationCode: null,
    workLocationName: null,
    crossBranchAllowed: false,
    isCrossBranch: false,
    shiftTemplateId: 'tpl-1',
    shiftCode: 'CA_SANG',
    shiftName: 'Ca sang',
    startMinute: 360,
    endMinute: 840,
    breakMinutes: 0,
    crossesMidnight: false,
    workDate: '2027-07-05',
    slotsNeeded: 1,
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

describe('Stage 38A S38A-5 Mobile zero-setup single-location defaults', () => {
  it('hides multi-branch filters and branch badges when 0 or 1 non-cross-branch location exists', () => {
    expect(formatShiftBranchBadge({ workLocationCode: null, workLocationName: null })).toBeNull();
    expect(formatShiftBranchBadge({ workLocationCode: 'CN-Q1', workLocationName: 'Quan 1' })).toBe('CN-Q1 · Quan 1');

    expect(hasMultiBranchOpenSlots([])).toBe(false);
    expect(hasMultiBranchOpenSlots([makeOpenSlot({ workLocationId: null, isCrossBranch: false })])).toBe(false);
    expect(hasMultiBranchOpenSlots([makeOpenSlot({ workLocationId: 'loc-q1', isCrossBranch: false })])).toBe(false);

    const multiSlots = [
      makeOpenSlot({ id: 'slot-home', workLocationId: 'loc-q1', workLocationCode: 'CN-Q1', isCrossBranch: false }),
      makeOpenSlot({
        id: 'slot-cross',
        workLocationId: 'loc-q7',
        workLocationCode: 'CN-Q7',
        crossBranchAllowed: true,
        isCrossBranch: true,
      }),
    ];
    expect(hasMultiBranchOpenSlots(multiSlots)).toBe(true);
    expect(filterOpenSlotsByBranch(multiSlots, 'home').map((s) => s.id)).toEqual(['slot-home']);
    expect(filterOpenSlotsByBranch(multiSlots, 'cross_branch').map((s) => s.id)).toEqual(['slot-cross']);
    expect(filterOpenSlotsByBranch(multiSlots, 'all').map((s) => s.id)).toEqual(['slot-home', 'slot-cross']);

    // Views gate branch coverage section visibility on branches/gaps existing
    const teamSrc = readHrFile('HrTeamConsoleView.tsx');
    const opsSrc = readHrFile('HrOpsPulseSection.tsx');
    expect(teamSrc).toContain('hasTeamBranchCoverage');
    expect(opsSrc).toContain('hasOpsBranchCoverage');
    expect(branchCoverageTone({ coveragePercent: null, criticalUnderstaffedCount: 0, understaffedCount: 0 })).toBe(
      'success',
    );
  });
});

describe('Stage 38A S38A-5 Mobile salary-free team console vs biometric owner-only VND ops pulse', () => {
  it('strips all VND/laborCost fields for team console and enforces owner/admin + biometric gate on ops pulse', async () => {
    // Role guard matrix
    expect(canViewOwnerBranchLaborCost('owner')).toBe(true);
    expect(canViewOwnerBranchLaborCost('admin')).toBe(true);
    expect(canViewOwnerBranchLaborCost('member')).toBe(false);
    expect(canViewOwnerBranchLaborCost('viewer')).toBe(false);

    // Salary-free projection strips laborCost and includesLaborCost completely
    const rawWithCost = makeSampleSummary(true);
    const safeSummary = toSalaryFreeBranchSummary(rawWithCost);
    const safeJson = JSON.stringify(safeSummary);
    expect(safeJson).not.toMatch(/laborCost|includesLaborCost|21700000|18500000|3200000|estimatedTotalLaborCostVnd/);
    expect(safeSummary.branches).toHaveLength(1);
    expect(safeSummary.branches[0]!.workLocationCode).toBe('CN-Q1');

    // Owner labor cost extractor refuses member/viewer and works for owner/admin
    expect(extractOwnerBranchLaborCost(rawWithCost, 'member')).toBeNull();
    expect(extractOwnerBranchLaborCost(rawWithCost, 'viewer')).toBeNull();
    const ownerCost = extractOwnerBranchLaborCost(rawWithCost, 'owner');
    expect(ownerCost?.totals.estimatedTotalLaborCostVnd).toBe('21700000');

    // Action layer fails closed before RPC for non-owner/admin on loadHrOwnerBranchLaborCost
    const summarySpy = vi.fn(async () => rawWithCost);
    const branchGapsSpy = vi.fn(async () => ({
      legalEntityId: 'le-1',
      dateFrom: '2027-07-05',
      dateTo: '2027-07-11',
      criticalCount: 0,
      warnCount: 0,
      totalGaps: 0,
      manageableLocationIds: [],
      gaps: [],
    }));
    const mockDeps = {
      client: {
        hr: {
          workLocations: { summary: summarySpy },
          shifts: { coverage: { branchGaps: branchGapsSpy } },
        },
      } as unknown as LudyClient,
      isOffline: false,
    };

    const memberAttempt = await loadHrOwnerBranchLaborCost(mockDeps, {}, 'member');
    expect(memberAttempt).toEqual({ ok: false, reason: 'forbidden' });
    const viewerAttempt = await loadHrOwnerBranchLaborCost(mockDeps, {}, 'viewer');
    expect(viewerAttempt).toEqual({ ok: false, reason: 'forbidden' });
    expect(summarySpy).not.toHaveBeenCalled();

    // Salary-free loader strips laborCost even if backend returns it
    const teamSummaryRes = await loadHrSalaryFreeBranchSummary(mockDeps, {});
    expect(teamSummaryRes.ok).toBe(true);
    if (teamSummaryRes.ok) {
      expect(JSON.stringify(teamSummaryRes.value)).not.toContain('21700000');
      expect(JSON.stringify(teamSummaryRes.value)).not.toContain('laborCost');
    }

    // Gaps loader forces includeCandidates: false
    await loadHrBranchGapsSummary(mockDeps, {});
    expect(branchGapsSpy).toHaveBeenCalledWith(expect.objectContaining({ includeCandidates: false }));

    // Biometric branch-cost gate locks and purges HR_OPS_BRANCH_COST_QUERY_PREFIX on app background
    const removed: unknown[] = [];
    const cancelled: unknown[] = [];
    const fakeQc = {
      cancelQueries: vi.fn(async (arg: unknown) => {
        cancelled.push(arg);
      }),
      removeQueries: vi.fn((arg: unknown) => {
        removed.push(arg);
      }),
    };
    const gate = createBranchCostGate({
      authenticate: vi.fn().mockResolvedValue(true),
      level: vi.fn().mockResolvedValue('biometric'),
      purgeQueries: () => purgeOpsBranchCostQueries(fakeQc),
    });
    expect(await gate.unlock('https://app.ludy.vn:demo:u1', 'Unlock VND cost')).toEqual({ ok: true });
    expect(gate.snapshot().status).toBe('unlocked');
    gate.syncContext({
      scopeKey: 'https://app.ludy.vn:demo:u1',
      isActiveTab: true,
      isAppActive: false,
      isBackgrounded: true,
      isSessionActive: true,
    });
    expect(gate.snapshot().status).toBe('locked');
    expect(removed).toContainEqual({ queryKey: HR_OPS_BRANCH_COST_QUERY_PREFIX });
    expect(cancelled).toContainEqual({ queryKey: HR_OPS_BRANCH_COST_QUERY_PREFIX });

    // Source boundary verification on HrTeamConsoleView, HrOpsPulseSection, HrOpsCommandView, HrWorkspaceScreen
    const teamSrc = readHrFile('HrTeamConsoleView.tsx');
    expect(teamSrc).toContain('loadHrSalaryFreeBranchSummary');
    expect(teamSrc).not.toMatch(
      /loadHrOwnerBranchLaborCost|extractOwnerBranchLaborCost|formatBranchLaborVnd|estimatedTotalLaborCostVnd|\blaborCost\b/,
    );

    const opsSrc = readHrFile('HrOpsPulseSection.tsx');
    expect(opsSrc).toContain('createBranchCostGate');
    expect(opsSrc).toContain('purgeOpsBranchCostQueries');
    expect(opsSrc).toContain('AppState');
    expect(opsSrc).toMatch(/staleTime:\s*0/);
    expect(opsSrc).toMatch(/gcTime:\s*0/);

    const cmdSrc = readHrFile('HrOpsCommandView.tsx');
    expect(cmdSrc).toContain('purgeOpsBranchCostQueries');

    const workspaceSrc = readHrFile('HrWorkspaceScreen.tsx');
    expect(workspaceSrc).toContain('purgeOpsBranchCostQueries');
    expect(workspaceSrc).toContain('hrTeamBranchSummaryScopeKey');
    expect(workspaceSrc).toContain('hrOpsBranchSummaryScopeKey');
  });
});

describe('Stage 38A S38A-5 Mobile Art. 109 rest guard, Art. 107 OT warnings & action feed routing', () => {
  it('enforces Art. 109 < 12h rest boundary and formats all 5 Art. 107 OT warning codes in vi/en', () => {
    const publishedNight: HrShiftAssignmentView = {
      id: 'assign-night',
      legalEntityId: 'le-1',
      employeeId: 'emp-1',
      employeeName: 'Nguyen Van An',
      departmentId: null,
      departmentName: null,
      workLocationId: 'loc-q7',
      workLocationCode: 'CN-Q7',
      workLocationName: 'Quan 7',
      shiftTemplateId: 'tpl-night',
      shiftCode: 'CA_DEM',
      shiftName: 'Ca dem',
      startMinute: 1320, // 22:00
      endMinute: 360, // 06:00 next day
      breakMinutes: 0,
      graceLateMinutes: 10,
      graceEarlyMinutes: 10,
      crossesMidnight: true,
      workDate: '2027-07-05',
      note: null,
      publishStatus: 'published',
      publishedAt: '2027-07-01T00:00:00Z',
      updatedAt: '2027-07-01T00:00:00Z',
    };

    // 0h rest (Tue 06:00 -> Tue 06:00) flagged
    const zeroRest = detectAdjacentShortRestConflict(
      { workDate: '2027-07-06', startMinute: 360, endMinute: 840, crossesMidnight: false },
      [publishedNight],
    );
    expect(zeroRest).not.toBeNull();
    expect(zeroRest!.gapMinutes).toBe(0);

    // 719 min rest (11h59m) flagged and truncated to '11.9' (never rounded up to '12')
    const almostTwelve = detectAdjacentShortRestConflict(
      { workDate: '2027-07-06', startMinute: 360 + 719, endMinute: 360 + 719 + 240, crossesMidnight: false },
      [publishedNight],
    );
    expect(almostTwelve).not.toBeNull();
    expect(almostTwelve!.gapMinutes).toBe(719);
    expect(almostTwelve!.gapHours).toBe('11.9');

    // Exact 720 min (12h) rest is compliant
    const exactTwelve = detectAdjacentShortRestConflict(
      { workDate: '2027-07-06', startMinute: 360 + 720, endMinute: 360 + 720 + 240, crossesMidnight: false },
      [publishedNight],
    );
    expect(exactTwelve).toBeNull();

    // Draft assignments ignored; excludeAssignmentId respected for swap self-replacement
    expect(
      detectAdjacentShortRestConflict(
        { workDate: '2027-07-06', startMinute: 360, endMinute: 840, crossesMidnight: false },
        [{ ...publishedNight, publishStatus: 'draft' }],
      ),
    ).toBeNull();
    expect(
      detectAdjacentShortRestConflict(
        { workDate: '2027-07-06', startMinute: 360, endMinute: 840, crossesMidnight: false, excludeAssignmentId: 'assign-night' },
        [publishedNight],
      ),
    ).toBeNull();

    // Art. 107 OT warning codes + vi/en formatting
    expect(HR_OT_CAP_WARNING_CODES).toEqual([
      'daily_combined_12h_exceeded',
      'monthly_ot_near_cap',
      'monthly_ot_exceeded',
      'annual_ot_near_cap',
      'annual_ot_exceeded',
    ]);
    const tVi = createTranslator('vi');
    const shiftsViRecord = HR_SHIFTS_MESSAGES.vi as Record<string, string>;
    const shiftsEnRecord = HR_SHIFTS_MESSAGES.en as Record<string, string>;
    for (const code of HR_OT_CAP_WARNING_CODES) {
      const key = otCapWarningMessageKey(code);
      expect(shiftsViRecord[key], `vi key ${key}`).toBeTruthy();
      expect(shiftsEnRecord[key], `en key ${key}`).toBeTruthy();
      const severity = code.includes('exceeded') ? 'critical' : 'warn';
      expect(otCapWarningTone(severity)).toBe(severity === 'critical' ? 'danger' : 'warn');
      const formattedVi = formatOtCapWarning(
        { code, severity, actualHours: '42', limitHours: '40', percentOfCap: 105, ruleRef: 'Art. 107' },
        tVi,
      );
      expect(formattedVi).toContain('42');
      expect(formattedVi).toContain('40');
    }
    expect(
      hasCriticalOtCapWarning([
        { code: 'monthly_ot_near_cap', severity: 'warn', actualHours: '34', limitHours: '40', percentOfCap: 85, ruleRef: 'Art. 107' },
      ]),
    ).toBe(false);
    expect(
      hasCriticalOtCapWarning([
        { code: 'daily_combined_12h_exceeded', severity: 'critical', actualHours: '13', limitHours: '12', percentOfCap: 108, ruleRef: 'Art. 107' },
      ]),
    ).toBe(true);

    // Vy / Ops action feed watch key mapping
    expect(actionFeedItemTitleKey('shift-understaffed')).toBe('hr.ops.feed.items.shift-understaffed');
    expect(actionFeedItemTitleKey('overtime-cap-risk')).toBe('hr.ops.feed.items.overtime-cap-risk');
    expect(HR_OPS_PULSE_MESSAGES.vi['hr.ops.feed.items.shift-understaffed']).toBeTruthy();
    expect(HR_OPS_PULSE_MESSAGES.en['hr.ops.feed.items.shift-understaffed']).toBeTruthy();
    expect(HR_OPS_PULSE_MESSAGES.vi['hr.ops.feed.items.overtime-cap-risk']).toBeTruthy();
    expect(HR_OPS_PULSE_MESSAGES.en['hr.ops.feed.items.overtime-cap-risk']).toBeTruthy();
  });
});

describe('Stage 38A S38A-5 Mobile Vy-only Q&A compliance, i18n parity & workspace import hygiene', () => {
  it('enforces SPDX, Vy-only compliance, zero em/en dashes, and vi/en i18n parity across Stage 38A mobile files', () => {
    const stage38aFiles = [
      'HrShiftsView.tsx',
      'HrTeamConsoleView.tsx',
      'HrOpsPulseSection.tsx',
      'HrOpsCommandView.tsx',
      'HrWorkspaceScreen.tsx',
      'branch-coverage-model.ts',
      'branch-coverage-actions.ts',
      'shifts-model.ts',
      'shifts-actions.ts',
      'ops-pulse-model.ts',
      'i18n-shifts.ts',
      'i18n-team.ts',
      'i18n-ops-pulse.ts',
    ];
    for (const file of stage38aFiles) {
      const src = readHrFile(file);
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), `${file} SPDX header`).toBe(true);
      expect(src, `${file} must not contain Unicode em/en dashes`).not.toMatch(/[\u2014\u2013]/);
      expect(src, `${file} Vy-only compliance`).not.toMatch(
        /Hỏi Ly|Ask Ly|Cộng sự nhân sự Ly|HR coworker Ly|trợ lý Ly|assistant Ly|chatbot/i,
      );
      expect(src, `${file} no console.*`).not.toMatch(/\bconsole\.(log|warn|error|info|debug)\b/);
      expect(src, `${file} no forbidden storage/WebView/Linking APIs`).not.toMatch(
        /AsyncStorage|localStorage|sessionStorage|expo-secure-store|expo-file-system|\bWebView\b|Linking\.openURL/,
      );
    }

    const bundles: ReadonlyArray<{ name: string; vi: Record<string, string>; en: Record<string, string> }> = [
      { name: 'i18n-shifts', vi: HR_SHIFTS_MESSAGES.vi, en: HR_SHIFTS_MESSAGES.en },
      { name: 'i18n-team', vi: HR_TEAM_MESSAGES.vi, en: HR_TEAM_MESSAGES.en },
      { name: 'i18n-ops-pulse', vi: HR_OPS_PULSE_MESSAGES.vi, en: HR_OPS_PULSE_MESSAGES.en },
    ];
    for (const b of bundles) {
      expect(Object.keys(b.vi).sort(), `${b.name} key parity`).toEqual(Object.keys(b.en).sort());
      for (const [k, viVal] of Object.entries(b.vi)) {
        const enVal = b.en[k]!;
        expect(viVal.trim().length, `${b.name}.${k} vi non-empty`).toBeGreaterThan(0);
        expect(enVal.trim().length, `${b.name}.${k} en non-empty`).toBeGreaterThan(0);
        expect(extractPlaceholders(viVal), `${b.name}.${k} placeholder parity`).toEqual(extractPlaceholders(enVal));
        expect(viVal, `${b.name}.${k} vi no em/en dash`).not.toMatch(/[\u2014\u2013]/);
        expect(enVal, `${b.name}.${k} en no em/en dash`).not.toMatch(/[\u2014\u2013]/);
        expect(viVal, `${b.name}.${k} vi Vy-only`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|chatbot/i);
        expect(enVal, `${b.name}.${k} en Vy-only`).not.toMatch(/Hỏi Ly|Ask Ly|assistant Ly|chatbot/i);
      }
    }
  });

  it('enforces mobile boundary hygiene: zero @ludy/kernel-contract or @ludy/l10n-vn imports in apps/mobile/src/', () => {
    const srcFiles = collectSourceFiles(MOBILE_SRC);
    expect(srcFiles.length).toBeGreaterThan(0);
    for (const file of srcFiles) {
      const src = readFileSync(file, 'utf8');
      expect(src, `${file} must not import @ludy/kernel-contract`).not.toMatch(
        /from\s+['"]@ludy\/kernel-contract(?:\/[^'"]*)?['"]|import\s*\(\s*['"]@ludy\/kernel-contract/,
      );
      expect(src, `${file} must not import @ludy/l10n-vn`).not.toMatch(
        /from\s+['"]@ludy\/l10n-vn(?:\/[^'"]*)?['"]|import\s*\(\s*['"]@ludy\/l10n-vn/,
      );
    }
  });
});
