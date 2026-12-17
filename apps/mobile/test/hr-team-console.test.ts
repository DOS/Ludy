// SPDX-License-Identifier: AGPL-3.0-only
// Unit, clean-batch filtering, self-block guard, delegation badge, unlinked manager access,
// deterministic AI-off coverage summary, copy hygiene, and @ludy/kernel-contract sync tests for S33-4 (#9482).

import type { LudyClient } from '@ludy/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { HR_TEAM_MESSAGES } from '../src/screens/hr/i18n-team.ts';
import {
  loadHrTeamAiStatus,
  loadHrTeamManagerConsole,
  requestHrTeamCoverageAdvice,
  submitHrTeamBatchDecide,
  submitHrTeamSingleDecide,
} from '../src/screens/hr/team-console-actions.ts';
import {
  attentionFlagBadgeTone,
  attentionFlagMessageKey,
  buildCleanBatchDecideInput,
  buildCleanBatchSummary,
  buildCoverageAdviseInput,
  buildDepartmentSwitcherModel,
  buildDeterministicCoverageSummary,
  buildSingleDecideInput,
  buildTeamAiStatusInput,
  buildTeamConsoleReadInput,
  canOpenTeamSubTab,
  classifyTeamActionError,
  coverageRiskMessageKey,
  coverageRiskTone,
  doesQueueItemOverlapDate,
  filterTeamQueueItems,
  formatOtHoursRatio,
  HR_TEAM_BATCH_MAX,
  isCleanBatchItem,
  isUnlinkedTeamManager,
  lyModeBadgeTone,
  lyModeMessageKey,
  otWatchStatusMessageKey,
  otWatchStatusTone,
  queueKindMessageKey,
  summarizeOtWatch,
  teamFailureMessageKey,
  type HrTeamManagerConsoleResult,
  type HrTeamManagerDepartmentMeta,
  type HrTeamManagerOtCapWatchItem,
  type HrTeamManagerQueueItem,
} from '../src/screens/hr/team-console-model.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface HrTeamContractExports {
  zHrTeamManagerConsoleReadInput: ContractSchema;
  zHrTeamManagerConsoleAiStatusInput: ContractSchema;
  zHrTeamManagerCoverageAdviseInput: ContractSchema;
  zHrApprovalsBatchDecide: ContractSchema;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const LE_ID = '00000000-0000-4000-8000-000000009481';
const DEPT_A = '00000000-0000-4000-8000-000000009482';
const DEPT_B = '00000000-0000-4000-8000-000000009483';
const DELEGATOR_ID = '00000000-0000-4000-8000-000000009484';
const EMP_1 = '00000000-0000-4000-8000-000000009485';
const EMP_2 = '00000000-0000-4000-8000-000000009486';
const EMP_SELF = '00000000-0000-4000-8000-000000009487';

function makeUuid(seq: number): string {
  return `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
}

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

async function loadTeamContract(): Promise<HrTeamContractExports> {
  const url = resolvePackageEntry('packages/kernel-contract');
  return (await import(/* @vite-ignore */ url)) as HrTeamContractExports;
}

function makeDept(overrides: Partial<HrTeamManagerDepartmentMeta> = {}): HrTeamManagerDepartmentMeta {
  return {
    id: DEPT_A,
    legalEntityId: LE_ID,
    name: 'Engineering',
    activeHeadcount: 8,
    pendingCount: 3,
    viaDelegation: false,
    delegatorUserId: null,
    delegatorName: null,
    ...overrides,
  };
}

function makeQueueItem(overrides: Partial<HrTeamManagerQueueItem> = {}): HrTeamManagerQueueItem {
  const id = overrides.id ?? makeUuid(1);
  const kind = overrides.kind ?? 'leave_request';
  return {
    id,
    kind,
    subKind: 'annual_leave',
    employeeId: EMP_1,
    employeeName: 'Nguyen Van An',
    employeeCode: 'NV-0001',
    departmentId: DEPT_A,
    departmentName: 'Engineering',
    submittedAt: '2026-12-17T08:00:00.000Z',
    summary: 'annual_leave (2026-12-20 - 2026-12-20, 1d)',
    dateRange: { startOn: '2026-12-20', endOn: '2026-12-20' },
    viaDelegation: false,
    delegatorUserId: null,
    delegatorName: null,
    isSelfBlocked: false,
    hasCoverageOverlap: false,
    exceedsOtCap: false,
    cleanBatchEligible: true,
    attentionFlags: [],
    approvalPayload: { kind, id },
    ...overrides,
  };
}

function makeOtWatchItem(
  overrides: Partial<HrTeamManagerOtCapWatchItem> = {},
): HrTeamManagerOtCapWatchItem {
  return {
    employeeId: EMP_2,
    employeeName: 'Tran Thi Binh',
    employeeCode: 'NV-0002',
    departmentId: DEPT_A,
    departmentName: 'Engineering',
    ytdHours: '185.5',
    annualCapHours: 200,
    utilizationPct: 93,
    status: 'warning',
    ...overrides,
  };
}

function makeConsoleResult(
  overrides: Partial<HrTeamManagerConsoleResult> = {},
): HrTeamManagerConsoleResult {
  const strip = Array.from({ length: 14 }, (_, idx) => {
    const day = 17 + idx;
    const date = `2026-12-${String(day).padStart(2, '0')}`;
    if (idx === 1) {
      return {
        date,
        dayAlias: 'D2',
        activeHeadcount: 8,
        approvedAbsenceCount: 4,
        pendingLeaveCount: 1,
        coveragePct: 50,
        projectedCoveragePct: 38,
        riskLevel: 'risk' as const,
      };
    }
    if (idx === 3) {
      return {
        date,
        dayAlias: 'D4',
        activeHeadcount: 8,
        approvedAbsenceCount: 1,
        pendingLeaveCount: 1,
        coveragePct: 88,
        projectedCoveragePct: 75,
        riskLevel: 'watch' as const,
      };
    }
    return {
      date,
      dayAlias: `D${idx + 1}`,
      activeHeadcount: 8,
      approvedAbsenceCount: 0,
      pendingLeaveCount: 0,
      coveragePct: 100,
      projectedCoveragePct: 100,
      riskLevel: 'normal' as const,
    };
  });

  return {
    managesTeam: true,
    asOfDate: '2026-12-17',
    departments: [makeDept()],
    selectedDepartmentId: DEPT_A,
    kpis: {
      pendingCount: 4,
      cleanBatchEligibleCount: 1,
      highRiskDaysCount: 1,
      watchDaysCount: 1,
      otCapWatchCount: 1,
    },
    coverageStrip: strip,
    pendingQueue: [
      makeQueueItem({ id: makeUuid(10), kind: 'leave_request', cleanBatchEligible: true }),
      makeQueueItem({
        id: makeUuid(11),
        kind: 'leave_request',
        hasCoverageOverlap: true,
        cleanBatchEligible: false,
        attentionFlags: ['team_overlap'],
        dateRange: { startOn: '2026-12-18', endOn: '2026-12-18' },
      }),
      makeQueueItem({
        id: makeUuid(12),
        kind: 'overtime_request',
        exceedsOtCap: true,
        cleanBatchEligible: false,
        attentionFlags: ['exceeds_annual_ot_cap'],
      }),
      makeQueueItem({
        id: makeUuid(13),
        kind: 'shift_swap',
        employeeId: EMP_SELF,
        isSelfBlocked: true,
        cleanBatchEligible: false,
      }),
    ],
    otCapWatch: [makeOtWatchItem()],
    ...overrides,
  };
}

describe('Clean batch filtering, <= 100 cap, and self-block guards', () => {
  it('excludes isSelfBlocked and flagged items even if server flag is dirty', () => {
    const clean = makeQueueItem({ id: makeUuid(1), kind: 'leave_request' });
    const selfWithCleanTrue = makeQueueItem({
      id: makeUuid(2),
      kind: 'shift_swap',
      isSelfBlocked: true,
      cleanBatchEligible: true,
    });
    const overlapWithCleanTrue = makeQueueItem({
      id: makeUuid(3),
      kind: 'leave_request',
      hasCoverageOverlap: true,
      cleanBatchEligible: true,
      attentionFlags: ['team_overlap'],
    });
    const otCapWithCleanTrue = makeQueueItem({
      id: makeUuid(4),
      kind: 'overtime_request',
      exceedsOtCap: true,
      cleanBatchEligible: true,
      attentionFlags: ['exceeds_monthly_ot_cap'],
    });
    const unmatchedCorr = makeQueueItem({
      id: makeUuid(5),
      kind: 'attendance_correction',
      cleanBatchEligible: true,
      attentionFlags: ['correction_unmatched'],
    });

    const items = [clean, selfWithCleanTrue, overlapWithCleanTrue, otCapWithCleanTrue, unmatchedCorr];
    expect(items.map(isCleanBatchItem)).toEqual([true, false, false, false, false]);

    const summary = buildCleanBatchSummary(items);
    expect(summary.cleanCount).toBe(1);
    expect(summary.submittableCount).toBe(1);
    expect(summary.selfBlockedCount).toBe(1);
    expect(summary.overlapCount).toBe(1);
    expect(summary.otCapRiskCount).toBe(1);
    expect(summary.otherFlaggedCount).toBe(1);
    expect(summary.excludedCount).toBe(4);

    const payload = buildCleanBatchDecideInput(items, '  Duyet nhom sach  ');
    expect(payload).toEqual({
      ok: true,
      payload: {
        items: [{ kind: 'leave_request', id: makeUuid(1) }],
        decision: 'approve',
        note: 'Duyet nhom sach',
      },
    });
  });

  it('caps clean batch payloads at 100 unique items and rejects empty clean batches', () => {
    const clean120 = Array.from({ length: 120 }, (_, idx) =>
      makeQueueItem({
        id: makeUuid(1000 + idx),
        kind: idx % 2 === 0 ? 'leave_request' : 'attendance_correction',
      }),
    );
    const duplicate = makeQueueItem({
      id: makeUuid(1000),
      kind: 'leave_request',
    });

    const summary = buildCleanBatchSummary([duplicate, ...clean120]);
    expect(summary.cleanCount).toBe(121);
    expect(summary.submittableCount).toBe(HR_TEAM_BATCH_MAX);
    expect(summary.remainingAboveLimitCount).toBe(21);

    const built = buildCleanBatchDecideInput([duplicate, ...clean120], '   ');
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.payload.items).toHaveLength(100);
      expect(built.payload.note).toBeUndefined();
    }

    expect(
      buildCleanBatchDecideInput([makeQueueItem({ id: makeUuid(9), isSelfBlocked: true })]),
    ).toEqual({
      ok: false,
      reason: 'empty-batch',
    });
  });

  it('blocks self-approval and self-rejection at both model and RPC action layers', async () => {
    const selfItem = makeQueueItem({
      id: makeUuid(20),
      employeeId: EMP_SELF,
      isSelfBlocked: true,
      cleanBatchEligible: false,
    });
    expect(buildSingleDecideInput(selfItem, 'approve')).toEqual({
      ok: false,
      reason: 'self-blocked',
    });
    expect(buildSingleDecideInput(selfItem, 'reject', 'note')).toEqual({
      ok: false,
      reason: 'self-blocked',
    });

    const batchDecide = vi.fn();
    const client = { hr: { approvals: { batchDecide } } } as unknown as LudyClient;
    const res = await submitHrTeamSingleDecide({ client }, { item: selfItem, decision: 'approve' });
    expect(res).toEqual({ ok: false, reason: 'self-blocked' });
    expect(batchDecide).not.toHaveBeenCalled();
  });

  it('scopes clean batch summary and payload to active category, readiness, and coverage-date filters', () => {
    const cleanLeave = makeQueueItem({
      id: makeUuid(30),
      kind: 'leave_request',
      dateRange: { startOn: '2026-12-20', endOn: '2026-12-20' },
    });
    const flaggedLeave = makeQueueItem({
      id: makeUuid(31),
      kind: 'leave_request',
      hasCoverageOverlap: true,
      cleanBatchEligible: false,
      attentionFlags: ['team_overlap'],
      dateRange: { startOn: '2026-12-18', endOn: '2026-12-18' },
    });
    const cleanOt = makeQueueItem({
      id: makeUuid(32),
      kind: 'overtime_request',
      dateRange: { startOn: '2026-12-21', endOn: '2026-12-21' },
    });
    const flaggedOt = makeQueueItem({
      id: makeUuid(33),
      kind: 'overtime_request',
      exceedsOtCap: true,
      cleanBatchEligible: false,
      attentionFlags: ['exceeds_annual_ot_cap'],
      dateRange: { startOn: '2026-12-21', endOn: '2026-12-21' },
    });
    const selfSwap = makeQueueItem({
      id: makeUuid(34),
      kind: 'shift_swap',
      employeeId: EMP_SELF,
      isSelfBlocked: true,
      cleanBatchEligible: false,
      dateRange: { startOn: '2026-12-22', endOn: '2026-12-22' },
    });

    const queue = [cleanLeave, flaggedLeave, cleanOt, flaggedOt, selfSwap];

    const unfiltered = buildCleanBatchSummary(
      filterTeamQueueItems(queue, { category: 'all', readiness: 'all', coverageDate: null }),
    );
    expect(unfiltered.cleanCount).toBe(2);
    expect(unfiltered.cleanItems.map((i) => i.id)).toEqual([cleanLeave.id, cleanOt.id]);

    const leaveFiltered = filterTeamQueueItems(queue, {
      category: 'leave_request',
      readiness: 'all',
      coverageDate: null,
    });
    const leaveBatch = buildCleanBatchSummary(leaveFiltered);
    expect(leaveBatch.cleanCount).toBe(1);
    expect(leaveBatch.submittableCount).toBe(1);
    expect(leaveBatch.cleanItems.map((i) => i.id)).toEqual([cleanLeave.id]);
    expect(leaveBatch.overlapCount).toBe(1);
    expect(leaveBatch.otCapRiskCount).toBe(0);
    expect(leaveBatch.selfBlockedCount).toBe(0);
    expect(buildCleanBatchDecideInput(leaveFiltered)).toEqual({
      ok: true,
      payload: {
        items: [{ kind: 'leave_request', id: cleanLeave.id }],
        decision: 'approve',
      },
    });

    const dateFiltered = filterTeamQueueItems(queue, {
      category: 'all',
      readiness: 'all',
      coverageDate: '2026-12-21',
    });
    const dateBatch = buildCleanBatchSummary(dateFiltered);
    expect(dateBatch.cleanCount).toBe(1);
    expect(dateBatch.cleanItems.map((i) => i.id)).toEqual([cleanOt.id]);
    expect(dateBatch.otCapRiskCount).toBe(1);
    expect(dateBatch.overlapCount).toBe(0);
    expect(buildCleanBatchDecideInput(dateFiltered)).toEqual({
      ok: true,
      payload: {
        items: [{ kind: 'overtime_request', id: cleanOt.id }],
        decision: 'approve',
      },
    });

    const reviewOnlyFiltered = filterTeamQueueItems(queue, {
      category: 'all',
      readiness: 'review',
      coverageDate: null,
    });
    const reviewBatch = buildCleanBatchSummary(reviewOnlyFiltered);
    expect(reviewBatch.cleanCount).toBe(0);
    expect(reviewBatch.submittableCount).toBe(0);
    expect(reviewBatch.cleanItems).toEqual([]);
    expect(reviewBatch.excludedCount).toBe(3);
    expect(buildCleanBatchDecideInput(reviewOnlyFiltered)).toEqual({
      ok: false,
      reason: 'empty-batch',
    });

    const emptyIntersection = filterTeamQueueItems(queue, {
      category: 'overtime_request',
      readiness: 'clean',
      coverageDate: '2026-12-20',
    });
    expect(buildCleanBatchSummary(emptyIntersection).cleanCount).toBe(0);
  });
});

describe('Delegation badges, unlinked manager access, coverage strip, and OT cap watch', () => {
  it('resolves delegation badges for single-dept, generic-delegator, and multi-dept scopes', () => {
    const directOnly = buildDepartmentSwitcherModel({
      departments: [makeDept({ id: DEPT_A, viaDelegation: false })],
      selectedDepartmentId: DEPT_A,
    });
    expect(directOnly.showSwitcher).toBe(false);
    expect(directOnly.delegationBadge).toBeNull();

    const delegatedSelected = buildDepartmentSwitcherModel({
      departments: [
        makeDept({ id: DEPT_A }),
        makeDept({
          id: DEPT_B,
          name: 'Sales',
          pendingCount: 2,
          viaDelegation: true,
          delegatorUserId: DELEGATOR_ID,
          delegatorName: 'Le Minh',
        }),
      ],
      selectedDepartmentId: DEPT_B,
    });
    expect(delegatedSelected.showSwitcher).toBe(true);
    expect(delegatedSelected.totalPendingCount).toBe(5);
    expect(delegatedSelected.delegationBadge).toEqual({
      kind: 'from',
      delegatorName: 'Le Minh',
    });

    const delegatedNoName = buildDepartmentSwitcherModel({
      departments: [
        makeDept({
          id: DEPT_B,
          viaDelegation: true,
          delegatorUserId: DELEGATOR_ID,
          delegatorName: null,
        }),
      ],
      selectedDepartmentId: DEPT_B,
    });
    expect(delegatedNoName.delegationBadge).toEqual({ kind: 'active' });

    const multiDelegatedAllScope = buildDepartmentSwitcherModel({
      departments: [
        makeDept({ id: DEPT_A, viaDelegation: true, delegatorName: 'Le Minh' }),
        makeDept({ id: DEPT_B, viaDelegation: true, delegatorName: 'Tran Ha' }),
      ],
      selectedDepartmentId: null,
    });
    expect(multiDelegatedAllScope.delegationBadge).toEqual({ kind: 'multi', count: 2 });
  });

  it('grants team console access to unlinked managers and active L1 delegates, while blocking viewers', () => {
    expect(
      canOpenTeamSubTab({
        role: 'viewer',
        profile: { linked: false, managesDepartmentCount: 2 },
        managesTeam: true,
      }),
    ).toBe(false);

    expect(
      isUnlinkedTeamManager({ linked: false, managesDepartmentCount: 1 }, false),
    ).toBe(true);
    expect(
      canOpenTeamSubTab({
        role: 'member',
        profile: { linked: false, managesDepartmentCount: 1 },
      }),
    ).toBe(true);

    expect(
      isUnlinkedTeamManager({ linked: false, managesDepartmentCount: 0 }, true),
    ).toBe(true);
    expect(
      canOpenTeamSubTab({
        role: 'member',
        profile: { linked: false, managesDepartmentCount: 0 },
        managesTeam: true,
      }),
    ).toBe(true);

    expect(
      isUnlinkedTeamManager({ linked: false, managesDepartmentCount: 0 }, false),
    ).toBe(false);
    expect(
      canOpenTeamSubTab({
        role: 'member',
        profile: { linked: false, managesDepartmentCount: 0 },
        managesTeam: false,
      }),
    ).toBe(false);

    expect(
      isUnlinkedTeamManager({ linked: true, managesDepartmentCount: 1 }, true),
    ).toBe(false);
  });

  it('filters pending queue by category, readiness, and 14-day coverage date and formats OT watch', () => {
    const consoleData = makeConsoleResult();
    expect(doesQueueItemOverlapDate(consoleData.pendingQueue[1]!, '2026-12-18')).toBe(true);
    expect(doesQueueItemOverlapDate(consoleData.pendingQueue[0]!, '2026-12-18')).toBe(false);

    expect(
      filterTeamQueueItems(consoleData.pendingQueue, {
        category: 'overtime_request',
        readiness: 'all',
        coverageDate: null,
      }),
    ).toHaveLength(1);

    expect(
      filterTeamQueueItems(consoleData.pendingQueue, {
        category: 'all',
        readiness: 'clean',
        coverageDate: null,
      }).map((i) => i.id),
    ).toEqual([makeUuid(10)]);

    expect(
      filterTeamQueueItems(consoleData.pendingQueue, {
        category: 'all',
        readiness: 'review',
        coverageDate: '2026-12-18',
      }).map((i) => i.id),
    ).toEqual([makeUuid(11)]);

    expect(coverageRiskTone('normal')).toBe('success');
    expect(coverageRiskTone('watch')).toBe('warn');
    expect(coverageRiskTone('risk')).toBe('danger');
    expect(coverageRiskMessageKey('risk')).toBe('hr.team.coverage.levels.risk');

    expect(formatOtHoursRatio('185.5', 200, 'vi')).toBe('185,5h / 200h');
    expect(formatOtHoursRatio('210.25', 200, 'en')).toBe('210.25h / 200h');
    expect(otWatchStatusTone('warning')).toBe('warn');
    expect(otWatchStatusTone('exceeded')).toBe('danger');
    expect(otWatchStatusMessageKey('exceeded')).toBe('hr.team.otWatch.status.exceeded');
    expect(
      summarizeOtWatch([
        makeOtWatchItem({ status: 'warning' }),
        makeOtWatchItem({ employeeId: EMP_1, status: 'exceeded', ytdHours: '205' }),
      ]),
    ).toEqual({ totalCount: 2, exceededCount: 1, warningCount: 1 });

    expect(queueKindMessageKey('shift_swap')).toBe('hr.team.kinds.shift_swap');
    expect(attentionFlagBadgeTone('exceeds_annual_ot_cap')).toBe('danger');
    expect(attentionFlagBadgeTone('correction_unmatched')).toBe('warn');
    expect(attentionFlagMessageKey('team_overlap')).toBe('hr.team.flags.team_overlap');
    expect(attentionFlagMessageKey('unknown_future_flag')).toBeNull();
  });
});

describe('Deterministic AI-off coverage summary, error mapping, and RPC actions', () => {
  it('produces zero-PII deterministic coverage advice when AI is off or unavailable', () => {
    const data = makeConsoleResult({
      departments: [
        makeDept({ id: DEPT_A, name: 'Phong Ky Thuat Confidential' }),
        makeDept({
          id: DEPT_B,
          name: 'Phong Kinh Doanh Secret',
          viaDelegation: true,
          delegatorName: 'Tran Bi Mat',
        }),
      ],
      selectedDepartmentId: null,
      otCapWatch: [
        makeOtWatchItem({
          employeeName: 'Tran Thi Binh Secret',
          employeeCode: 'NV-9999',
          status: 'exceeded',
          utilizationPct: 105,
        }),
      ],
    });

    const viBrief = buildDeterministicCoverageSummary(data, 'vi', 'off');
    expect(viBrief.ai).toBe('off');
    expect(viBrief.tainted).toBe(true);
    expect(viBrief.managesTeam).toBe(true);
    expect(viBrief.summary).toContain('2026-12-17');
    expect(viBrief.highlights.some((h) => h.includes('D2'))).toBe(true);
    expect(viBrief.nextActions.length).toBeGreaterThan(0);

    const serialized = JSON.stringify(viBrief);
    expect(serialized).not.toContain('Phong Ky Thuat Confidential');
    expect(serialized).not.toContain('Tran Bi Mat');
    expect(serialized).not.toContain('Tran Thi Binh Secret');
    expect(serialized).not.toContain('NV-9999');
    expect(serialized).not.toContain(DEPT_A);
    expect(serialized).not.toContain(EMP_2);

    const enCleanBrief = buildDeterministicCoverageSummary(
      makeConsoleResult({
        kpis: {
          pendingCount: 0,
          cleanBatchEligibleCount: 0,
          highRiskDaysCount: 0,
          watchDaysCount: 0,
          otCapWatchCount: 0,
        },
        coverageStrip: makeConsoleResult().coverageStrip.map((d) => ({
          ...d,
          riskLevel: 'normal' as const,
        })),
        pendingQueue: [],
        otCapWatch: [],
      }),
      'en',
      'over_budget',
    );
    expect(enCleanBrief.ai).toBe('over_budget');
    expect(enCleanBrief.tainted).toBe(true);
    expect(enCleanBrief.summary).toContain('no pending L1 requests');

    const nonManagerBrief = buildDeterministicCoverageSummary(
      makeConsoleResult({ managesTeam: false }),
      'en',
      'error',
    );
    expect(nonManagerBrief.managesTeam).toBe(false);
    expect(nonManagerBrief.tainted).toBe(true);
    expect(lyModeBadgeTone('over_budget')).toBe('warn');
    expect(lyModeBadgeTone('used')).toBe('info');
    expect(lyModeMessageKey('off')).toBe('hr.team.ly.modes.off');
  });

  it('does not claim normal 14-day coverage when watchDaysCount > 0 with zero pending and high-risk items', () => {
    const base = makeConsoleResult();
    const watchStrip = base.coverageStrip.map((day) => {
      if (day.dayAlias === 'D4') {
        return {
          ...day,
          approvedAbsenceCount: 1,
          pendingLeaveCount: 0,
          coveragePct: 88,
          projectedCoveragePct: 75,
          riskLevel: 'watch' as const,
        };
      }
      if (day.dayAlias === 'D6') {
        return {
          ...day,
          approvedAbsenceCount: 1,
          pendingLeaveCount: 0,
          coveragePct: 88,
          projectedCoveragePct: 80,
          riskLevel: 'watch' as const,
        };
      }
      return {
        ...day,
        approvedAbsenceCount: 0,
        pendingLeaveCount: 0,
        coveragePct: 100,
        projectedCoveragePct: 100,
        riskLevel: 'normal' as const,
      };
    });

    const watchOnlyData = makeConsoleResult({
      kpis: {
        pendingCount: 0,
        cleanBatchEligibleCount: 0,
        highRiskDaysCount: 0,
        watchDaysCount: 2,
        otCapWatchCount: 0,
      },
      coverageStrip: watchStrip,
      pendingQueue: [],
      otCapWatch: [],
    });

    const viWatchBrief = buildDeterministicCoverageSummary(watchOnlyData, 'vi', 'off');
    expect(viWatchBrief.summary).not.toContain('độ phủ 14 ngày ổn định');
    expect(viWatchBrief.summary).toContain('2 ngày cần chú ý');
    expect(viWatchBrief.deterministicSummary).toBe(viWatchBrief.summary);
    expect(viWatchBrief.highlights.some((h) => h.includes('D4') && h.includes('watch'))).toBe(
      true,
    );
    expect(viWatchBrief.highlights).not.toContain(
      'Tất cả 14 ngày tới đều đạt mức độ phủ bình thường.',
    );

    const enWatchBrief = buildDeterministicCoverageSummary(watchOnlyData, 'en', 'over_budget');
    expect(enWatchBrief.summary).not.toContain('14-day team coverage is normal');
    expect(enWatchBrief.summary).toContain('2 watch day(s)');
    expect(enWatchBrief.deterministicSummary).toBe(enWatchBrief.summary);
    expect(enWatchBrief.highlights.some((h) => h.includes('D4') && h.includes('watch'))).toBe(
      true,
    );
    expect(enWatchBrief.highlights).not.toContain(
      'All 14 upcoming days are at normal staffing coverage.',
    );

    const kpiOnlyWatchData = makeConsoleResult({
      kpis: {
        pendingCount: 0,
        cleanBatchEligibleCount: 0,
        highRiskDaysCount: 0,
        watchDaysCount: 2,
        otCapWatchCount: 0,
      },
      coverageStrip: watchStrip.map((d) => ({ ...d, riskLevel: 'normal' as const })),
      pendingQueue: [],
      otCapWatch: [],
    });
    const viKpiOnly = buildDeterministicCoverageSummary(kpiOnlyWatchData, 'vi', 'off');
    expect(viKpiOnly.highlights).toContain('Độ phủ 14 ngày có 0 ngày rủi ro cao và 2 ngày cần chú ý.');
    const enKpiOnly = buildDeterministicCoverageSummary(kpiOnlyWatchData, 'en', 'off');
    expect(enKpiOnly.highlights).toContain(
      '14-day coverage includes 0 high-risk day(s) and 2 watch day(s).',
    );
  });

  it('maps RPC errors and executes team console actions cleanly', async () => {
    expect(
      classifyTeamActionError({ code: 'HR_APPROVAL_BATCH_FORBIDDEN_KIND', status: 403 }).reason,
    ).toBe('batch-forbidden-kind');
    expect(classifyTeamActionError({ code: 'RATE_LIMITED', status: 429 }).reason).toBe(
      'rate-limited',
    );
    expect(classifyTeamActionError({ code: 'VALIDATION', status: 422 }).reason).toBe('validation');
    expect(classifyTeamActionError({ code: 'HR_LEAVE_REQUEST_INVALID_STATE', status: 409 }).reason).toBe(
      'conflict',
    );
    expect(teamFailureMessageKey('batch-forbidden-kind')).toBe('hr.team.error.batchForbiddenKind');
    expect(teamFailureMessageKey('forbidden')).toBe('hr.team.error.forbidden');
    expect(teamFailureMessageKey('conflict')).toBe('hr.team.error.conflict');

    const read = vi.fn(async () => makeConsoleResult());
    const aiStatus = vi.fn(async () => ({ aiStopped: false, aiBudgetSpent: false }));
    const adviseCoverage = vi.fn(async () =>
      buildDeterministicCoverageSummary(makeConsoleResult(), 'vi', 'used'),
    );
    const batchDecide = vi.fn(async () => ({
      decision: 'approve' as const,
      processedCount: 1,
      results: [{ kind: 'leave_request' as const, id: makeUuid(10), status: 'approved', viaDelegation: false }],
    }));

    const client = {
      hr: {
        team: {
          managerConsole: { read, aiStatus, adviseCoverage },
        },
        approvals: { batchDecide },
      },
    } as unknown as LudyClient;

    expect(await loadHrTeamManagerConsole({ client, isOffline: true })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(read).not.toHaveBeenCalled();

    const readOutcome = await loadHrTeamManagerConsole({ client }, { departmentId: DEPT_A });
    expect(readOutcome.ok).toBe(true);
    expect(read).toHaveBeenCalledWith({ departmentId: DEPT_A });

    const aiStatusOutcome = await loadHrTeamAiStatus({ client }, { departmentId: DEPT_A });
    expect(aiStatusOutcome).toEqual({
      ok: true,
      value: { aiStopped: false, aiBudgetSpent: false },
    });
    expect(aiStatus).toHaveBeenCalledWith({ departmentId: DEPT_A });

    const adviseOutcome = await requestHrTeamCoverageAdvice(
      { client },
      { departmentId: DEPT_A, asOfDate: '2026-12-17', lang: 'vi', withAi: true },
    );
    expect(adviseOutcome.ok).toBe(true);
    expect(adviseCoverage).toHaveBeenCalledWith({
      departmentId: DEPT_A,
      asOfDate: '2026-12-17',
      lang: 'vi',
      withAi: true,
    });

    const batchOutcome = await submitHrTeamBatchDecide(
      { client },
      { items: makeConsoleResult().pendingQueue, note: 'Clean batch' },
    );
    expect(batchOutcome.ok).toBe(true);
    expect(batchDecide).toHaveBeenCalledWith({
      items: [{ kind: 'leave_request', id: makeUuid(10) }],
      decision: 'approve',
      note: 'Clean batch',
    });

    const onKernelError = vi.fn();
    batchDecide.mockRejectedValueOnce({ code: 'STEP_UP_REQUIRED', status: 403 });
    const stepUpRes = await submitHrTeamSingleDecide(
      { client, onKernelError },
      { item: makeQueueItem({ id: makeUuid(10) }), decision: 'reject', note: 'Overlap' },
    );
    expect(stepUpRes).toMatchObject({ ok: false, reason: 'kernel-step-up' });
    expect(onKernelError).toHaveBeenCalledTimes(1);
  });
});

describe('Wiring, copy invariants, and @ludy/kernel-contract Zod sync', () => {
  it('enforces Vy-only coworker copy, zero em/en dashes, i18n parity, and workspace wiring', () => {
    const viKeys = Object.keys(HR_TEAM_MESSAGES.vi).sort();
    const enKeys = Object.keys(HR_TEAM_MESSAGES.en).sort();
    expect(enKeys).toEqual(viKeys);

    expect(HR_TEAM_MESSAGES.vi['hr.team.batch.approveButton']).toContain(
      'Duyệt nhanh nhóm đủ điều kiện',
    );
    expect(HR_TEAM_MESSAGES.vi['hr.team.ly.button']).toBe('Phân tích độ phủ nhóm (Ly)');

    for (const [key, viVal] of Object.entries(HR_TEAM_MESSAGES.vi)) {
      const enVal = HR_TEAM_MESSAGES.en[key as keyof typeof HR_TEAM_MESSAGES.en];
      expect(viVal.trim(), `vi.${key}`).not.toBe('');
      expect(enVal.trim(), `en.${key}`).not.toBe('');
      expect(enVal.match(/\{\w+\}/g)?.sort() ?? [], key).toEqual(
        viVal.match(/\{\w+\}/g)?.sort() ?? [],
      );
      expect(viVal, `vi.${key}`).not.toMatch(/[—–]/);
      expect(enVal, `en.${key}`).not.toMatch(/[—–]/);
      expect(viVal, `vi.${key}`).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly/i);
      expect(enVal, `en.${key}`).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly/i);
    }

    const workspaceSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrWorkspaceScreen.tsx'),
      'utf8',
    );
    expect(workspaceSrc).toContain("id: 'team'");
    expect(workspaceSrc).toContain('HrTeamConsoleView');
    expect(workspaceSrc).toContain('canOpenTeamSubTab');
    expect(workspaceSrc).toContain('isUnlinkedTeamManager');
    expect(workspaceSrc).toContain("'team-probe'");
    expect(workspaceSrc).toMatch(/res\.status === 'success' &&\s*res\.data\?\.linked === true/);

    const i18nSrc = readFileSync(join(MOBILE_ROOT, 'src', 'i18n.ts'), 'utf8');
    expect(i18nSrc).toContain('...HR_TEAM_MESSAGES.vi');
    expect(i18nSrc).toContain('...HR_TEAM_MESSAGES.en');

    for (const rel of [
      'src/screens/hr/team-console-model.ts',
      'src/screens/hr/team-console-actions.ts',
      'src/screens/hr/HrTeamConsoleView.tsx',
      'src/screens/hr/i18n-team.ts',
      'src/screens/hr/HrWorkspaceScreen.tsx',
    ]) {
      const content = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      const codeOnly = content
        .split('\n')
        .filter((line) => !line.trim().startsWith('//'))
        .join('\n');
      expect(content, rel).not.toMatch(/[—–]/);
      expect(codeOnly, rel).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly/i);
      expect(codeOnly, rel).not.toMatch(/@ludy\/kernel-contract|@ludy\/l10n-vn/);
    }
  });

  it('validates built RPC payloads against @ludy/kernel-contract Zod schemas', async () => {
    const contract = await loadTeamContract();

    expect(
      contract.zHrTeamManagerConsoleReadInput.safeParse(buildTeamConsoleReadInput({})).success,
    ).toBe(true);
    expect(
      contract.zHrTeamManagerConsoleReadInput.safeParse(
        buildTeamConsoleReadInput({ departmentId: DEPT_A, asOfDate: '2026-12-17' }),
      ).success,
    ).toBe(true);

    expect(
      contract.zHrTeamManagerConsoleAiStatusInput.safeParse(
        buildTeamAiStatusInput({ departmentId: DEPT_A }),
      ).success,
    ).toBe(true);

    expect(
      contract.zHrTeamManagerCoverageAdviseInput.safeParse(
        buildCoverageAdviseInput({
          departmentId: DEPT_A,
          asOfDate: '2026-12-17',
          lang: 'vi',
          withAi: true,
        }),
      ).success,
    ).toBe(true);
    expect(
      contract.zHrTeamManagerCoverageAdviseInput.safeParse(
        buildCoverageAdviseInput({ lang: 'en', withAi: false }),
      ).success,
    ).toBe(true);

    const cleanBatch = buildCleanBatchDecideInput(
      [makeQueueItem({ id: makeUuid(50), kind: 'attendance_correction' })],
      'Batch note',
    );
    expect(cleanBatch.ok).toBe(true);
    if (cleanBatch.ok) {
      expect(contract.zHrApprovalsBatchDecide.safeParse(cleanBatch.payload).success).toBe(true);
    }

    const singleReject = buildSingleDecideInput(
      makeQueueItem({ id: makeUuid(51), kind: 'overtime_request' }),
      'reject',
      '   ',
    );
    expect(singleReject.ok).toBe(true);
    if (singleReject.ok) {
      expect(contract.zHrApprovalsBatchDecide.safeParse(singleReject.payload).success).toBe(true);
    }
  });

  it('wires HrTeamConsoleView cleanBatch to filteredQueue while keeping readiness chip and KPI counts unfiltered', () => {
    const viewSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrTeamConsoleView.tsx'),
      'utf8',
    );
    expect(viewSrc).toMatch(
      /const cleanBatch = useMemo\(\s*\(\) => buildCleanBatchSummary\(filteredQueue\),\s*\[filteredQueue\],\s*\);/,
    );
    expect(viewSrc).not.toMatch(
      /const cleanBatch = useMemo\(\s*\(\) => buildCleanBatchSummary\(data\?\.pendingQueue/,
    );
    expect(viewSrc).toContain('cleanBatch.cleanItems.map(queueItemKey)');
    expect(viewSrc).toContain('cleanBatch.submittableCount');
    expect(viewSrc).toContain('cleanBatch.cleanCount === 0 || busyMutations');
    expect(viewSrc).toContain('items: cleanBatch.cleanItems.slice(0, HR_TEAM_BATCH_MAX)');
    expect(viewSrc).toMatch(
      /const queueBatchSummary = useMemo\(\s*\(\) => buildCleanBatchSummary\(data\?\.pendingQueue \?\? \[\]\),\s*\[data\?\.pendingQueue\],\s*\);/,
    );
    expect(viewSrc).toContain('queueBatchSummary.cleanCount');
    expect(viewSrc).toContain('queueBatchSummary.excludedCount');
  });
});
