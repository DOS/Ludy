// SPDX-License-Identifier: AGPL-3.0-only
// Unit, contract-sync, Global BHXH suppression, peer privacy, inline approval & clean batch,
// Ly 4 deterministic checks & #1210 Vy-only guard, offline 0-RPC guard, 5-trigger cache purge,
// Ops Pulse watch mapping (HR_OPS_PILLS unchanged), minHeight: 48 primitives, zero forbidden
// workspace imports, and vi/en i18n parity tests for Stage 44 S44-4 (issue #12706).

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import {
  clearChildHrQueries,
  HR_JOB_PAY_CHANGE_QUERY_PREFIX,
  HR_LEAVE_CALENDAR_GC_TIME_MS,
  HR_LEAVE_CALENDAR_QUERY_PREFIX,
  hrJobPayChangeListQueryKey,
  hrSelfLeavePreviewQueryKey,
  hrTeamLeaveCalendarAiStatusQueryKey,
  hrTeamLeaveCalendarBriefQueryKey,
  hrTeamLeaveCalendarReadQueryKey,
  LEAVE_CALENDAR_CACHE_PURGE_TRIGGERS,
  purgeLeaveCalendarQueriesForTrigger,
} from '../src/screens/hr/hr-query-cache.ts';
import { HR_LEAVE_CALENDAR_MESSAGES } from '../src/screens/hr/i18n-leave-calendar.ts';
import { HR_OPS_PULSE_MESSAGES } from '../src/screens/hr/i18n-ops-pulse.ts';
import {
  batchApproveCleanCalendarLeaveEntries,
  cancelOwnCalendarLeaveEntry,
  decideHrCalendarLeaveEntry,
  loadHrSelfLeavePreview,
  loadHrTeamLeaveCalendar,
  loadHrTeamLeaveCalendarAiStatus,
  requestHrTeamLeaveCalendarBrief,
} from '../src/screens/hr/leave-calendar-actions.ts';
import {
  applyQuickLeavePreset,
  buildCalendarBatchApproveInput,
  buildCalendarSingleDecisionInput,
  buildCalendarWindow,
  buildSelfLeavePreviewInput,
  buildTeamLeaveCalendarAiStatusInput,
  buildTeamLeaveCalendarBriefInput,
  buildTeamLeaveCalendarReadInput,
  classifyLeaveCalendarError,
  coverageRiskBadgeTone,
  coverageRiskLabelKey,
  HR_LEAVE_CALENDAR_BATCH_NOTE_MAX,
  HR_LEAVE_CALENDAR_CHECK_CODES,
  HR_LEAVE_CALENDAR_NOTE_MAX,
  HR_LEAVE_CALENDAR_VIEW_MODES,
  HR_LEAVE_QUICK_PRESETS,
  isCleanPendingCalendarEntry,
  isManagerCalendarCapability,
  leaveCalendarAiModeMessageKey,
  leaveCalendarAiModeTone,
  leaveCalendarCheckMessageKey,
  leaveCalendarCheckSeverityMessageKey,
  leaveCalendarCheckSeverityTone,
  leaveCalendarFailureMessageKey,
  leaveKindLabelKeyForPack,
  payrollImpactNoteMessageKey,
  projectCalendarEntryForDisplay,
  quickLeavePresetMessageKey,
  selectCleanPendingCalendarEntries,
  shouldBumpCalendarEpochForPurgeTrigger,
  shouldShowVnBhxhFields,
  stepCalendarAnchor,
  type HrLeaveCalendarAiMode,
  type HrLeavePayrollImpactNoteCode,
  type HrSelfLeavePreviewResult,
  type HrTeamLeaveCalendarBriefResult,
  type HrTeamLeaveCalendarEntry,
  type HrTeamLeaveCalendarReadResult,
} from '../src/screens/hr/leave-calendar-model.ts';
import { loadHrTodayLeaveCalendarWatches } from '../src/screens/hr/ops-pulse-actions.ts';
import {
  actionFeedItemTitleKey,
  HR_LEAVE_CALENDAR_WATCH_IDS,
  HR_OPS_PILLS,
  mergeActionFeedWithJobPayWatches,
  projectLeaveCalendarTodayWatches,
  resolveActionFeedNavigation,
} from '../src/screens/hr/ops-pulse-model.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const UUID_C = '33333333-3333-4333-8333-333333333333';
const UUID_D = '44444444-4444-4444-8444-444444444444';
const UUID_E = '55555555-5555-4555-8555-555555555555';

function makeCalendarEntry(
  overrides: Partial<HrTeamLeaveCalendarEntry> = {},
): HrTeamLeaveCalendarEntry {
  return {
    id: UUID_A,
    source: 'leave',
    legalEntityId: UUID_B,
    employeeId: UUID_C,
    employeeName: 'Nguyen Van A',
    departmentId: UUID_D,
    departmentName: 'Operations',
    workLocationId: UUID_E,
    startOn: '2026-06-10',
    endOn: '2026-06-11',
    days: '2',
    status: 'pending_l1',
    isSelf: false,
    kind: 'annual_leave',
    reason: 'Family travel',
    canAct: true,
    canApprove: true,
    canReject: true,
    canCancel: false,
    approvalStage: 'l1',
    isSelfBlocked: false,
    coverageBeforePct: 90,
    coverageAfterPct: 80,
    teammateOverlaps: [],
    ...overrides,
  };
}

describe('Stage 44 S44-4: 1-Tap Quick Presets & Global BHXH Suppression', () => {
  it('computes 1-tap quick duration presets and clamps Next Mon-Fri within a single calendar month', () => {
    expect(HR_LEAVE_QUICK_PRESETS).toEqual(['half_day', 'full_day', 'tomorrow', 'next_mon_fri']);
    for (const preset of HR_LEAVE_QUICK_PRESETS) {
      expect(quickLeavePresetMessageKey(preset)).toMatch(/^hr\.leaveCalendar\.presets\./);
    }

    expect(applyQuickLeavePreset('half_day', '2026-06-10')).toEqual({
      preset: 'half_day',
      startOn: '2026-06-10',
      endOn: '2026-06-10',
      days: '0.5',
      clampedToMonth: false,
    });
    expect(applyQuickLeavePreset('full_day', '2026-06-10')).toEqual({
      preset: 'full_day',
      startOn: '2026-06-10',
      endOn: '2026-06-10',
      days: '1',
      clampedToMonth: false,
    });
    expect(applyQuickLeavePreset('tomorrow', '2026-06-30')).toEqual({
      preset: 'tomorrow',
      startOn: '2026-07-01',
      endOn: '2026-07-01',
      days: '1',
      clampedToMonth: false,
    });
    // 2026-06-10 is Wednesday -> next Monday is 2026-06-15..2026-06-19
    expect(applyQuickLeavePreset('next_mon_fri', '2026-06-10')).toEqual({
      preset: 'next_mon_fri',
      startOn: '2026-06-15',
      endOn: '2026-06-19',
      days: '5',
      clampedToMonth: false,
    });
    // 2026-08-29 is Saturday -> next Monday is 2026-08-31, Friday would cross into September -> clamped to 2026-08-31
    expect(applyQuickLeavePreset('next_mon_fri', '2026-08-29')).toEqual({
      preset: 'next_mon_fri',
      startOn: '2026-08-31',
      endOn: '2026-08-31',
      days: '1',
      clampedToMonth: true,
    });
    // Deducts public/org holidays when supplied (both full week and month-end clamped week)
    expect(
      applyQuickLeavePreset('next_mon_fri', '2026-06-10', [
        {
          date: '2026-06-17',
          name: 'Company Holiday',
          kind: 'holiday',
          source: 'org_holiday',
          overrideId: UUID_A,
          note: null,
        },
      ]),
    ).toEqual({
      preset: 'next_mon_fri',
      startOn: '2026-06-15',
      endOn: '2026-06-19',
      days: '4',
      clampedToMonth: false,
    });
    // 2026-06-27 is Saturday -> next Monday is 2026-06-29..2026-06-30 (clamped), 1 holiday -> 1 workday
    expect(
      applyQuickLeavePreset('next_mon_fri', '2026-06-27', [
        {
          date: '2026-06-30',
          name: 'Month-end Holiday',
          kind: 'holiday',
          source: 'org_holiday',
          overrideId: UUID_B,
          note: null,
        },
      ]),
    ).toEqual({
      preset: 'next_mon_fri',
      startOn: '2026-06-29',
      endOn: '2026-06-30',
      days: '1',
      clampedToMonth: true,
    });
  });

  it('suppresses Vietnam BHXH fields and uses neutral Sick Leave / Parental Leave labels under Global pack', () => {
    expect(shouldShowVnBhxhFields('sickness_bhxh', 'vn')).toBe(true);
    expect(shouldShowVnBhxhFields('maternity_bhxh', 'vn')).toBe(true);
    expect(shouldShowVnBhxhFields('annual_leave', 'vn')).toBe(false);

    expect(shouldShowVnBhxhFields('sickness_bhxh', 'global')).toBe(false);
    expect(shouldShowVnBhxhFields('maternity_bhxh', 'global')).toBe(false);
    expect(shouldShowVnBhxhFields('annual_leave', 'global')).toBe(false);

    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');

    expect(tEn(leaveKindLabelKeyForPack('sickness_bhxh', 'global'))).toBe('Sick Leave');
    expect(tEn(leaveKindLabelKeyForPack('maternity_bhxh', 'global'))).toBe('Parental Leave');
    expect(tVi(leaveKindLabelKeyForPack('sickness_bhxh', 'global'))).toBe('Nghỉ ốm');
    expect(tVi(leaveKindLabelKeyForPack('maternity_bhxh', 'global'))).toBe('Nghỉ thai sản / chăm con');
    expect(tVi(leaveKindLabelKeyForPack('sickness_bhxh', 'global'))).not.toMatch(/BHXH/i);
    expect(tVi(leaveKindLabelKeyForPack('maternity_bhxh', 'global'))).not.toMatch(/BHXH/i);

    expect(tVi(leaveKindLabelKeyForPack('sickness_bhxh', 'vn'))).toContain('BHXH');
    expect(tVi(leaveKindLabelKeyForPack('maternity_bhxh', 'vn'))).toContain('BHXH');

    const leaveOtSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrLeaveOtView.tsx'),
      'utf8',
    );
    expect(leaveOtSrc).toContain('shouldShowVnBhxhFields(leaveKind, localizationPack)');
    expect(leaveOtSrc).toContain('leaveKindLabelKeyForPack(');
    expect(leaveOtSrc).toContain("localizationPack === 'vn' && item.hospitalDischargeOn");
    expect(leaveOtSrc).toContain("localizationPack === 'vn' && item.bhxhCertificateNo");
  });
});

describe('Stage 44 S44-4: Live Smart Preview & Contract Schema Sync', () => {
  it('validates self leave preview drafts and aligns strictly with kernel-contract Stage 44 Zod schemas', async () => {
    const contractUrl = pathToFileURL(
      join(REPO_ROOT, 'packages/kernel-contract/src/hr-stage44.ts'),
    ).href;
    const contract = (await import(contractUrl)) as {
      zHrSelfLeavePreviewInput: { safeParse: (v: unknown) => { success: boolean } };
      zHrTeamLeaveCalendarReadInput: { safeParse: (v: unknown) => { success: boolean } };
      zHrTeamLeaveCalendarAiStatusInput: { safeParse: (v: unknown) => { success: boolean } };
      zHrTeamLeaveCalendarBriefInput: { safeParse: (v: unknown) => { success: boolean } };
      HR_LEAVE_CALENDAR_CHECK_CODES: readonly string[];
    };
    const stage12bUrl = pathToFileURL(
      join(REPO_ROOT, 'packages/kernel-contract/src/hr-stage12b.ts'),
    ).href;
    const stage12bContract = (await import(stage12bUrl)) as {
      zHrApprovalsBatchDecide: { safeParse: (v: unknown) => { success: boolean } };
      zHrApprovalsBatchDecideResult: { safeParse: (v: unknown) => { success: boolean } };
    };

    expect([...HR_LEAVE_CALENDAR_CHECK_CODES]).toEqual([...contract.HR_LEAVE_CALENDAR_CHECK_CODES]);

    const previewBuilt = buildSelfLeavePreviewInput({
      startOn: '2026-06-15',
      endOn: '2026-06-19',
      kind: 'annual_leave',
      days: '4.5',
    });
    expect(previewBuilt.ok).toBe(true);
    if (previewBuilt.ok) {
      expect(contract.zHrSelfLeavePreviewInput.safeParse(previewBuilt.payload).success).toBe(true);
    }

    const previewNoDays = buildSelfLeavePreviewInput({
      startOn: '2026-06-15',
      endOn: '2026-06-15',
      kind: 'unpaid_leave',
      days: '',
    });
    expect(previewNoDays.ok).toBe(true);
    if (previewNoDays.ok) {
      expect(contract.zHrSelfLeavePreviewInput.safeParse(previewNoDays.payload).success).toBe(true);
    }

    // Reject multi-month, end before start, non-0.5 steps, and days exceeding span
    expect(
      buildSelfLeavePreviewInput({
        startOn: '2026-06-29',
        endOn: '2026-07-02',
        kind: 'annual_leave',
        days: '3',
      }),
    ).toEqual({ ok: false, reason: 'multi-month' });
    expect(
      buildSelfLeavePreviewInput({
        startOn: '2026-06-15',
        endOn: '2026-06-14',
        kind: 'annual_leave',
        days: '1',
      }),
    ).toEqual({ ok: false, reason: 'end-before-start' });
    expect(
      buildSelfLeavePreviewInput({
        startOn: '2026-06-15',
        endOn: '2026-06-15',
        kind: 'annual_leave',
        days: '0.25',
      }),
    ).toEqual({ ok: false, reason: 'invalid-days' });
    expect(
      buildSelfLeavePreviewInput({
        startOn: '2026-06-15',
        endOn: '2026-06-15',
        kind: 'annual_leave',
        days: '0',
      }),
    ).toEqual({ ok: false, reason: 'invalid-days' });
    expect(
      buildSelfLeavePreviewInput({
        startOn: '2026-06-15',
        endOn: '2026-06-15',
        kind: 'annual_leave',
        days: '01',
      }),
    ).toEqual({ ok: false, reason: 'invalid-days' });
    expect(
      buildSelfLeavePreviewInput({
        startOn: '2026-06-15',
        endOn: '2026-06-15',
        kind: 'annual_leave',
        days: '2',
      }),
    ).toEqual({ ok: false, reason: 'days-exceed-span' });

    const calRead = buildTeamLeaveCalendarReadInput({
      startOn: '2026-06-01',
      endOn: '2026-06-30',
      viewMode: 'month',
      departmentId: UUID_D,
      workLocationId: UUID_E,
      includePending: true,
    });
    expect(calRead.ok).toBe(true);
    if (calRead.ok) {
      expect(contract.zHrTeamLeaveCalendarReadInput.safeParse(calRead.payload).success).toBe(true);
    }

    const aiStatusInput = buildTeamLeaveCalendarAiStatusInput({
      departmentId: UUID_D,
      workLocationId: UUID_E,
    });
    expect(contract.zHrTeamLeaveCalendarAiStatusInput.safeParse(aiStatusInput).success).toBe(true);

    const briefBuilt = buildTeamLeaveCalendarBriefInput({
      startOn: '2026-06-01',
      endOn: '2026-06-14',
      departmentId: UUID_D,
      lang: 'vi',
      checksOnly: true,
      withAi: false,
    });
    expect(briefBuilt.ok).toBe(true);
    if (briefBuilt.ok) {
      expect(contract.zHrTeamLeaveCalendarBriefInput.safeParse(briefBuilt.payload).success).toBe(
        true,
      );
    }

    // Batch approve note cap aligns with zHrApprovalNote (.max(500))
    const batchOk = buildCalendarBatchApproveInput({
      entries: [makeCalendarEntry()],
      note: 'a'.repeat(500),
    });
    expect(batchOk.ok).toBe(true);
    if (batchOk.ok) {
      expect(stage12bContract.zHrApprovalsBatchDecide.safeParse(batchOk.payload).success).toBe(
        true,
      );
    }
    expect(
      buildCalendarBatchApproveInput({
        entries: [makeCalendarEntry()],
        note: 'a'.repeat(501),
      }),
    ).toEqual({ ok: false, reason: 'note-invalid' });
    expect(
      stage12bContract.zHrApprovalsBatchDecideResult.safeParse({
        decision: 'approve',
        processedCount: 1,
        results: [],
      }).success,
    ).toBe(true);
  });

  it('maps coverage risk tones and all payroll impact note codes cleanly', () => {
    expect(coverageRiskBadgeTone('normal')).toBe('success');
    expect(coverageRiskBadgeTone('watch')).toBe('warn');
    expect(coverageRiskBadgeTone('risk')).toBe('danger');
    expect(coverageRiskLabelKey('risk')).toBe('hr.leaveCalendar.preview.risk.risk');

    const noteCodes: readonly HrLeavePayrollImpactNoteCode[] = [
      'paid_leave_no_deduction',
      'unpaid_prorata_estimated',
      'unpaid_no_prior_payslip',
      'vn_bhxh_social_insurance_fund',
      'global_statutory_or_unpaid_policy',
    ];
    for (const code of noteCodes) {
      expect(payrollImpactNoteMessageKey(code)).toBe(`hr.leaveCalendar.preview.payroll.${code}`);
    }
  });
});

describe('Stage 44 S44-4: Team OOO Calendar Window, Peer Privacy & Manager Inline Approvals', () => {
  it('builds and steps 2-week and month calendar windows (including leap February) and rejects >93 days', () => {
    expect(HR_LEAVE_CALENDAR_VIEW_MODES).toEqual(['two_week', 'month']);
    expect(buildCalendarWindow('2026-06-10', 'two_week')).toEqual({
      startOn: '2026-06-10',
      endOn: '2026-06-23',
      viewMode: 'two_week',
    });
    expect(buildCalendarWindow('2028-02-15', 'month')).toEqual({
      startOn: '2028-02-01',
      endOn: '2028-02-29',
      viewMode: 'month',
    });
    expect(stepCalendarAnchor('2026-06-10', 'two_week', 1)).toBe('2026-06-24');
    expect(stepCalendarAnchor('2026-06-10', 'two_week', -1)).toBe('2026-05-27');
    expect(stepCalendarAnchor('2026-01-15', 'month', -1)).toBe('2025-12-01');
    expect(stepCalendarAnchor('2026-12-15', 'month', 1)).toBe('2027-01-01');

    expect(
      buildTeamLeaveCalendarReadInput({
        startOn: '2026-01-01',
        endOn: '2026-05-01',
        viewMode: 'month',
      }),
    ).toEqual({ ok: false, reason: 'invalid-range' });
  });

  it('enforces strict peer privacy for staff_peer while preserving own pending cancel and manager controls', () => {
    expect(isManagerCalendarCapability('staff_peer')).toBe(false);
    expect(isManagerCalendarCapability('l1_manager')).toBe(true);
    expect(isManagerCalendarCapability('hr_admin')).toBe(true);

    const peerOther = makeCalendarEntry({
      isSelf: false,
      kind: 'sickness_bhxh',
      reason: 'Private medical reason',
      canAct: true,
      canApprove: true,
      canReject: true,
      canCancel: true,
      coverageBeforePct: 90,
      coverageAfterPct: 60,
    });
    const projectedOther = projectCalendarEntryForDisplay(peerOther, 'staff_peer');
    expect(projectedOther.kind).toBeNull();
    expect(projectedOther.reason).toBeNull();
    expect(projectedOther.canAct).toBe(false);
    expect(projectedOther.canApprove).toBe(false);
    expect(projectedOther.canReject).toBe(false);
    expect(projectedOther.canCancel).toBe(false);
    expect(projectedOther.coverageBeforePct).toBeNull();
    expect(projectedOther.coverageAfterPct).toBeNull();
    expect(projectedOther.teammateOverlaps).toEqual([]);

    const peerSelf = makeCalendarEntry({
      isSelf: true,
      canCancel: true,
      kind: 'annual_leave',
      reason: 'Own note',
    });
    const projectedSelf = projectCalendarEntryForDisplay(peerSelf, 'staff_peer');
    expect(projectedSelf.kind).toBeNull();
    expect(projectedSelf.reason).toBeNull();
    expect(projectedSelf.canCancel).toBe(true);

    const managerEntry = projectCalendarEntryForDisplay(peerOther, 'l1_manager');
    expect(managerEntry.kind).toBe('sickness_bhxh');
    expect(managerEntry.reason).toBe('Private medical reason');
    expect(managerEntry.coverageBeforePct).toBe(90);
    expect(managerEntry.coverageAfterPct).toBe(60);
    expect(managerEntry.canApprove).toBe(true);
  });

  it('routes inline approval/rejection stages, blocks self-approval, and filters clean pending batch entries', () => {
    const l1Entry = makeCalendarEntry({
      id: UUID_A,
      approvalStage: 'l1',
      startOn: '2026-06-10',
      endOn: '2026-06-11',
    });
    const finalEntry = makeCalendarEntry({
      id: UUID_B,
      status: 'pending_final',
      approvalStage: 'final',
      startOn: '2026-06-15',
      endOn: '2026-06-16',
    });
    const selfBlocked = makeCalendarEntry({ id: UUID_C, isSelfBlocked: true, isSelf: true });
    const overlapEntry = makeCalendarEntry({
      id: UUID_D,
      teammateOverlaps: [
        {
          requestId: UUID_E,
          employeeId: UUID_E,
          employeeName: 'Teammate B',
          startOn: '2026-06-10',
          endOn: '2026-06-10',
          source: 'leave',
        },
      ],
    });
    const lowCoverageEntry = makeCalendarEntry({ id: UUID_E, coverageAfterPct: 65 });
    const tripEntry = makeCalendarEntry({ source: 'trip', status: 'approved', canApprove: false });

    expect(buildCalendarSingleDecisionInput({ entry: l1Entry, decision: 'approve', note: 'OK' })).toEqual({
      ok: true,
      stage: 'l1',
      payload: { requestId: UUID_A, note: 'OK' },
    });
    expect(buildCalendarSingleDecisionInput({ entry: finalEntry, decision: 'approve' })).toEqual({
      ok: true,
      stage: 'final',
      payload: { requestId: UUID_B },
    });
    expect(
      buildCalendarSingleDecisionInput({ entry: l1Entry, decision: 'reject', note: 'Coverage' }),
    ).toEqual({
      ok: true,
      stage: 'reject',
      payload: { requestId: UUID_A, note: 'Coverage' },
    });
    // Single decision permits up to HR_LEAVE_CALENDAR_NOTE_MAX (2000) while batch caps at 500
    expect(HR_LEAVE_CALENDAR_NOTE_MAX).toBe(2000);
    expect(HR_LEAVE_CALENDAR_BATCH_NOTE_MAX).toBe(500);
    expect(
      buildCalendarSingleDecisionInput({
        entry: l1Entry,
        decision: 'approve',
        note: 'n'.repeat(1500),
      }).ok,
    ).toBe(true);
    expect(
      buildCalendarSingleDecisionInput({
        entry: l1Entry,
        decision: 'approve',
        note: 'n'.repeat(HR_LEAVE_CALENDAR_NOTE_MAX + 1),
      }),
    ).toEqual({ ok: false, reason: 'note-invalid' });
    expect(buildCalendarSingleDecisionInput({ entry: selfBlocked, decision: 'approve' })).toEqual({
      ok: false,
      reason: 'self-blocked',
    });
    expect(buildCalendarSingleDecisionInput({ entry: tripEntry, decision: 'approve' })).toEqual({
      ok: false,
      reason: 'not-actionable',
    });

    expect(isCleanPendingCalendarEntry(l1Entry)).toBe(true);
    expect(isCleanPendingCalendarEntry(finalEntry)).toBe(true);
    expect(isCleanPendingCalendarEntry(selfBlocked)).toBe(false);
    expect(isCleanPendingCalendarEntry(overlapEntry)).toBe(false);
    expect(isCleanPendingCalendarEntry(lowCoverageEntry)).toBe(false);
    expect(isCleanPendingCalendarEntry(tripEntry)).toBe(false);

    const selected = selectCleanPendingCalendarEntries([
      l1Entry,
      finalEntry,
      selfBlocked,
      overlapEntry,
      lowCoverageEntry,
      tripEntry,
    ]);
    expect(selected.cleanItems.map((e) => e.id)).toEqual([UUID_A, UUID_B]);
    expect(selected.totalCleanCount).toBe(2);
    expect(selected.remainingAboveLimitCount).toBe(0);

    // Pairwise pending overlap in the same department excludes both from clean batch
    const mutualA = makeCalendarEntry({
      id: UUID_A,
      departmentId: UUID_D,
      startOn: '2026-06-10',
      endOn: '2026-06-11',
      coverageAfterPct: 75,
    });
    const mutualB = makeCalendarEntry({
      id: UUID_B,
      departmentId: UUID_D,
      startOn: '2026-06-11',
      endOn: '2026-06-12',
      coverageAfterPct: 75,
    });
    const otherDept = makeCalendarEntry({
      id: UUID_C,
      departmentId: UUID_E,
      startOn: '2026-06-10',
      endOn: '2026-06-11',
      coverageAfterPct: 80,
    });
    const mutualSelected = selectCleanPendingCalendarEntries([mutualA, mutualB, otherDept]);
    expect(mutualSelected.cleanItems.map((e) => e.id)).toEqual([UUID_C]);
    expect(mutualSelected.totalCleanCount).toBe(1);

    const batchBuilt = buildCalendarBatchApproveInput({
      entries: [l1Entry, overlapEntry, selfBlocked],
    });
    expect(batchBuilt).toEqual({
      ok: true,
      count: 1,
      payload: {
        items: [{ kind: 'leave_request', id: UUID_A }],
        decision: 'approve',
      },
    });
    expect(buildCalendarBatchApproveInput({ entries: [overlapEntry, selfBlocked] })).toEqual({
      ok: false,
      reason: 'empty-batch',
    });
  });

  it('maps Ly 4 deterministic check codes, AI modes, and calendar error reasons cleanly', () => {
    for (const code of HR_LEAVE_CALENDAR_CHECK_CODES) {
      expect(leaveCalendarCheckMessageKey(code)).toBe(`hr.leaveCalendar.ly.check.${code}`);
    }
    expect(leaveCalendarCheckSeverityTone('info')).toBe('info');
    expect(leaveCalendarCheckSeverityTone('warn')).toBe('warn');
    expect(leaveCalendarCheckSeverityTone('block')).toBe('danger');
    expect(leaveCalendarCheckSeverityMessageKey('block')).toBe('hr.leaveCalendar.ly.severity.block');

    const aiModes: readonly HrLeaveCalendarAiMode[] = [
      'used',
      'off',
      'over_budget',
      'rate_limited',
      'refused',
      'unavailable',
      'not_requested',
    ];
    for (const mode of aiModes) {
      expect(leaveCalendarAiModeMessageKey(mode)).toBe(`hr.leaveCalendar.ly.mode.${mode}`);
      expect(['success', 'warn', 'info']).toContain(leaveCalendarAiModeTone(mode));
    }

    expect(classifyLeaveCalendarError({ code: 'RATE_LIMITED', status: 429 }).reason).toBe(
      'rate-limited',
    );
    expect(classifyLeaveCalendarError({ code: 'HR_SELF_APPROVAL_BLOCKED' }).reason).toBe(
      'self-blocked',
    );
    expect(leaveCalendarFailureMessageKey('invalid-range')).toBe(
      'hr.leaveCalendar.error.invalidRange',
    );
    expect(leaveCalendarFailureMessageKey('self-blocked')).toBe('hr.leaveCalendar.card.selfBlocked');
  });
});

describe('Stage 44 S44-4: Strict Offline 0-RPC Guard & Online RPC Wiring', () => {
  it('fires 0 RPCs across every Stage 44 action when offline and calls exact client methods when online', async () => {
    const selfPreview = vi.fn(async () => ({}) as HrSelfLeavePreviewResult);
    const selfCancel = vi.fn(async () => ({
      requestId: UUID_A,
      status: 'cancelled' as const,
      payrollLeaveEntryId: null,
    }));
    const calRead = vi.fn(async () => ({}) as HrTeamLeaveCalendarReadResult);
    const calAiStatus = vi.fn(async () => ({ aiStopped: false, aiBudgetSpent: false }));
    const calBrief = vi.fn(async () => ({}) as HrTeamLeaveCalendarBriefResult);
    const approveL1 = vi.fn(async () => ({
      requestId: UUID_A,
      status: 'pending_final' as const,
      payrollLeaveEntryId: null,
    }));
    const approveFinal = vi.fn(async () => ({
      requestId: UUID_B,
      status: 'approved' as const,
      payrollLeaveEntryId: null,
    }));
    const reject = vi.fn(async () => ({
      requestId: UUID_A,
      status: 'rejected' as const,
      payrollLeaveEntryId: null,
    }));
    const batchDecide = vi.fn(async () => ({
      decision: 'approve' as const,
      processedCount: 1,
      results: [],
    }));

    const client = {
      hr: {
        self: {
          leave: {
            preview: selfPreview,
            cancel: selfCancel,
          },
        },
        team: {
          leaveCalendar: {
            read: calRead,
            aiStatus: calAiStatus,
            brief: calBrief,
          },
        },
        leaveRequests: {
          approveL1,
          approveFinal,
          reject,
        },
        approvals: {
          batchDecide,
        },
      },
    } as unknown as LudyClient;

    const entryL1 = makeCalendarEntry({ id: UUID_A, approvalStage: 'l1' });
    const entryFinal = makeCalendarEntry({
      id: UUID_B,
      status: 'pending_final',
      approvalStage: 'final',
    });

    // Offline: 0 RPCs
    expect(
      await loadHrSelfLeavePreview(
        { client, isOffline: true },
        { startOn: '2026-06-10', endOn: '2026-06-10', kind: 'annual_leave', days: '1' },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await loadHrTeamLeaveCalendar(
        { client, isOffline: true },
        { startOn: '2026-06-01', endOn: '2026-06-14', viewMode: 'two_week' },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(await loadHrTeamLeaveCalendarAiStatus({ client, isOffline: true })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(
      await requestHrTeamLeaveCalendarBrief(
        { client, isOffline: true },
        { startOn: '2026-06-01', endOn: '2026-06-14', lang: 'vi', checksOnly: true, withAi: false },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await decideHrCalendarLeaveEntry(
        { client, isOffline: true },
        { entry: entryL1, decision: 'approve' },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await batchApproveCleanCalendarLeaveEntries(
        { client, isOffline: true },
        { entries: [entryL1] },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(await cancelOwnCalendarLeaveEntry({ client, isOffline: true }, UUID_A)).toEqual({
      ok: false,
      reason: 'offline',
    });

    expect(selfPreview).not.toHaveBeenCalled();
    expect(calRead).not.toHaveBeenCalled();
    expect(calAiStatus).not.toHaveBeenCalled();
    expect(calBrief).not.toHaveBeenCalled();
    expect(approveL1).not.toHaveBeenCalled();
    expect(approveFinal).not.toHaveBeenCalled();
    expect(reject).not.toHaveBeenCalled();
    expect(batchDecide).not.toHaveBeenCalled();
    expect(selfCancel).not.toHaveBeenCalled();

    // Online: exact RPCs
    expect(
      (
        await loadHrSelfLeavePreview(
          { client, isOffline: false },
          { startOn: '2026-06-10', endOn: '2026-06-10', kind: 'annual_leave', days: '1' },
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await loadHrTeamLeaveCalendar(
          { client, isOffline: false },
          { startOn: '2026-06-01', endOn: '2026-06-14', viewMode: 'two_week' },
        )
      ).ok,
    ).toBe(true);
    expect((await loadHrTeamLeaveCalendarAiStatus({ client, isOffline: false })).ok).toBe(true);
    expect(
      (
        await requestHrTeamLeaveCalendarBrief(
          { client, isOffline: false },
          { startOn: '2026-06-01', endOn: '2026-06-14', lang: 'vi', checksOnly: false, withAi: true },
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await decideHrCalendarLeaveEntry(
          { client, isOffline: false },
          { entry: entryL1, decision: 'approve' },
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await decideHrCalendarLeaveEntry(
          { client, isOffline: false },
          { entry: entryFinal, decision: 'approve' },
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await decideHrCalendarLeaveEntry(
          { client, isOffline: false },
          { entry: entryL1, decision: 'reject', note: 'Overlap' },
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await batchApproveCleanCalendarLeaveEntries(
          { client, isOffline: false },
          { entries: [entryL1] },
        )
      ).ok,
    ).toBe(true);
    expect((await cancelOwnCalendarLeaveEntry({ client, isOffline: false }, UUID_A)).ok).toBe(true);

    expect(selfPreview).toHaveBeenCalledTimes(1);
    expect(calRead).toHaveBeenCalledTimes(1);
    expect(calAiStatus).toHaveBeenCalledTimes(1);
    expect(calBrief).toHaveBeenCalledTimes(1);
    expect(approveL1).toHaveBeenCalledTimes(1);
    expect(approveFinal).toHaveBeenCalledTimes(1);
    expect(reject).toHaveBeenCalledTimes(1);
    expect(batchDecide).toHaveBeenCalledTimes(1);
    expect(selfCancel).toHaveBeenCalledTimes(1);
  });
});

describe('Stage 44 S44-4: 5-Trigger Cache Purge of HR_LEAVE_CALENDAR_QUERY_PREFIX (gcTime: 0)', () => {
  it('purges all leave-calendar query keys across all 5 triggers while preserving unrelated caches', () => {
    expect(HR_LEAVE_CALENDAR_QUERY_PREFIX).toEqual(['hr', 'leave-calendar']);
    expect(HR_LEAVE_CALENDAR_GC_TIME_MS).toBe(0);
    expect(LEAVE_CALENDAR_CACHE_PURGE_TRIGGERS).toEqual([
      'lock',
      'tab-leave',
      'app-background',
      'org-switch',
      'session-inactive',
    ]);

    for (const trigger of LEAVE_CALENDAR_CACHE_PURGE_TRIGGERS) {
      expect(shouldBumpCalendarEpochForPurgeTrigger(trigger)).toBe(true);
      const qc = new QueryClient();
      const previewKey = hrSelfLeavePreviewQueryKey(
        'https://ludy.example',
        'acme',
        'u1',
        '2026-06-10',
        '2026-06-10',
        'annual_leave',
        '1',
      );
      const readKey = hrTeamLeaveCalendarReadQueryKey(
        'https://ludy.example',
        'acme',
        'u1',
        '2026-06-01',
        '2026-06-14',
        'two_week',
      );
      const aiKey = hrTeamLeaveCalendarAiStatusQueryKey('https://ludy.example', 'acme', 'u1');
      const briefKey = hrTeamLeaveCalendarBriefQueryKey(
        'https://ludy.example',
        'acme',
        'u1',
        '2026-06-01',
        '2026-06-14',
      );
      const unrelatedKey = ['hr', 'holidays', 'https://ludy.example', 'acme'] as const;

      qc.setQueryData(previewKey, { preview: true });
      qc.setQueryData(readKey, { read: true });
      qc.setQueryData(aiKey, { aiStopped: false });
      qc.setQueryData(briefKey, { summary: 'ok' });
      qc.setQueryData(unrelatedKey, { keep: true });

      expect(purgeLeaveCalendarQueriesForTrigger(qc, trigger)).toBe(trigger);

      expect(qc.getQueryData(previewKey)).toBeUndefined();
      expect(qc.getQueryData(readKey)).toBeUndefined();
      expect(qc.getQueryData(aiKey)).toBeUndefined();
      expect(qc.getQueryData(briefKey)).toBeUndefined();
      expect(qc.getQueryData(unrelatedKey)).toEqual({ keep: true });
    }

    // clearChildHrQueries purges both Stage 43 and Stage 44 prefixes together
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
    qc.setQueryData(jobPayKey, [1]);
    qc.setQueryData(calKey, { entries: [] });
    clearChildHrQueries(qc, 'https://ludy.example', 'acme', 'lock');
    expect(qc.getQueryData(jobPayKey)).toBeUndefined();
    expect(qc.getQueryData(calKey)).toBeUndefined();
    expect(HR_JOB_PAY_CHANGE_QUERY_PREFIX).toEqual(['hr', 'job-pay-change']);
  });

  it('verifies static wiring of gcTime: HR_LEAVE_CALENDAR_GC_TIME_MS and all 5 purge triggers across HR screens', () => {
    const workspaceSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrWorkspaceScreen.tsx'),
      'utf8',
    );
    expect(workspaceSrc).toContain('HR_LEAVE_CALENDAR_QUERY_PREFIX');
    expect(workspaceSrc).toContain("purgeLeaveCalendarQueriesForTrigger(qc, 'org-switch')");
    expect(workspaceSrc).toContain("purgeLeaveCalendarQueriesForTrigger(qc, 'tab-leave')");
    expect(workspaceSrc).toContain("purgeLeaveCalendarQueriesForTrigger(qc, 'app-background')");
    expect(workspaceSrc).toContain("purgeLeaveCalendarQueriesForTrigger(qc, 'lock')");
    expect(workspaceSrc).toContain("purgeLeaveCalendarQueriesForTrigger(qc, 'session-inactive')");

    const cardSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrTeamLeaveCalendarCard.tsx'),
      'utf8',
    );
    expect(cardSrc).toContain('gcTime: HR_LEAVE_CALENDAR_GC_TIME_MS');
    expect(cardSrc).toContain("purgeWithTrigger('org-switch')");
    expect(cardSrc).toContain("purgeWithTrigger('tab-leave')");
    expect(cardSrc).toContain("purgeWithTrigger('app-background')");
    expect(cardSrc).toContain("purgeWithTrigger('lock')");
    expect(cardSrc).toContain("purgeWithTrigger('session-inactive')");

    const leaveOtSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrLeaveOtView.tsx'),
      'utf8',
    );
    expect(leaveOtSrc).toContain('gcTime: HR_LEAVE_CALENDAR_GC_TIME_MS');

    const peopleDocsSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrPeopleDocsView.tsx'),
      'utf8',
    );
    expect(peopleDocsSrc).toContain('<HrTeamLeaveCalendarCard');

    const teamConsoleSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrTeamConsoleView.tsx'),
      'utf8',
    );
    expect(teamConsoleSrc).toContain('<HrTeamLeaveCalendarCard');
    expect(teamConsoleSrc).toContain("purgeLeaveCalendarQueriesForTrigger(qc, 'org-switch')");
    expect(teamConsoleSrc).toContain("purgeLeaveCalendarQueriesForTrigger(qc, 'tab-leave')");
  });
});

describe('Stage 44 S44-4: Ops Pulse Watches Without Altering HR_OPS_PILLS', () => {
  it('keeps HR_OPS_PILLS completely unchanged and maps hr-leave-overlap-risk and hr-leave-pending-overdue', async () => {
    expect(HR_OPS_PILLS).toEqual(['pulse', 'payroll-close', 'recruiting']);
    expect(HR_LEAVE_CALENDAR_WATCH_IDS).toEqual([
      'hr-leave-overlap-risk',
      'hr-leave-pending-overdue',
    ]);

    const projected = projectLeaveCalendarTodayWatches(
      [
        {
          id: 'hr-leave-overlap-risk',
          count: 2,
          severity: 'warn',
          dueAt: '2026-06-15T23:59:59+07:00',
          href: '/hr/attendance?tab=approvals&view=leave-calendar',
        },
        {
          id: 'hr-leave-pending-overdue',
          count: 3,
          severity: 'warn',
          dueAt: '2026-06-08T23:59:59+07:00',
        },
        {
          id: 'hr-job-pay-change-pending-approval',
          count: 4,
          severity: 'warn',
        },
        {
          id: 'hr-leave-overlap-risk',
          count: 0,
          severity: 'warn',
        },
      ],
      '2026-06-10',
    );

    expect(projected).toHaveLength(2);
    expect(projected[0]).toMatchObject({
      id: 'hr-leave-overlap-risk',
      bucket: 'within_7d',
      severity: 'warn',
      count: 2,
      dueDate: '2026-06-15',
      href: '/hr/attendance?tab=approvals&view=leave-calendar',
    });
    expect(projected[1]).toMatchObject({
      id: 'hr-leave-pending-overdue',
      bucket: 'overdue',
      severity: 'warn',
      count: 3,
      dueDate: '2026-06-08',
      href: '/hr/attendance?tab=approvals&view=leave-calendar&filter=overdue',
    });

    for (const watch of projected) {
      expect(actionFeedItemTitleKey(watch.id)).toBe(`hr.ops.feed.items.${watch.id}`);
      expect(resolveActionFeedNavigation(watch, { canOpenTeam: true })).toEqual({
        kind: 'in-app',
        targetTab: 'team',
        buttonLabelKey: 'hr.ops.feed.actions.openTeamLeaveCalendar',
      });
      expect(resolveActionFeedNavigation(watch, { canOpenTeam: false })).toEqual({
        kind: 'web-only',
        guidanceKey: 'hr.ops.feed.guidance.attendance',
      });
    }

    const merged = mergeActionFeedWithJobPayWatches([], null, projected);
    expect(merged.items.map((i) => i.id)).toEqual([
      'hr-leave-overlap-risk',
      'hr-leave-pending-overdue',
    ]);
    expect(merged.bucketCounts.total).toBe(5);
    expect(merged.bucketCounts.within_7d).toBe(2);
    expect(merged.bucketCounts.overdue).toBe(3);

    const todayList = vi.fn(async () => ({
      items: [
        {
          id: 'hr-leave-overlap-risk',
          count: 2,
          severity: 'warn' as const,
          dueAt: '2026-06-15T23:59:59+07:00',
        },
      ],
    }));
    const client = { today: { list: todayList } } as unknown as LudyClient;

    expect(await loadHrTodayLeaveCalendarWatches({ client, isOffline: true })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(todayList).not.toHaveBeenCalled();

    const online = await loadHrTodayLeaveCalendarWatches({ client, isOffline: false });
    expect(online.ok).toBe(true);
    if (online.ok) {
      expect(online.value).toHaveLength(1);
      expect(online.value[0]?.id).toBe('hr-leave-overlap-risk');
    }
    expect(todayList).toHaveBeenCalledTimes(1);

    const pulseSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrOpsPulseSection.tsx'),
      'utf8',
    );
    expect(pulseSrc).toContain('todayLeaveCalendarWatchesQuery');
    expect(pulseSrc).toContain('loadHrTodayLeaveCalendarWatches');
  });
});

describe('Stage 44 S44-4: Hygiene, Zero Workspace Imports, minHeight: 48, #1210 Vy-Only & vi/en Parity', () => {
  const stage44SrcFiles = [
    'src/screens/hr/hr-query-cache.ts',
    'src/screens/hr/i18n-leave-calendar.ts',
    'src/screens/hr/leave-calendar-model.ts',
    'src/screens/hr/leave-calendar-actions.ts',
    'src/screens/hr/HrTeamLeaveCalendarCard.tsx',
    'src/screens/hr/HrLeaveOtView.tsx',
    'src/screens/hr/HrPeopleDocsView.tsx',
    'src/screens/hr/HrTeamConsoleView.tsx',
    'src/screens/hr/HrWorkspaceScreen.tsx',
    'src/screens/hr/HrOpsPulseSection.tsx',
    'src/screens/hr/ops-pulse-model.ts',
    'src/screens/hr/ops-pulse-actions.ts',
    'src/screens/hr/i18n-ops-pulse.ts',
  ] as const;

  const sharedPrimitiveUiScreens = [
    'src/screens/hr/HrTeamLeaveCalendarCard.tsx',
    'src/screens/hr/HrLeaveOtView.tsx',
    'src/screens/hr/HrPeopleDocsView.tsx',
    'src/screens/hr/HrOpsPulseSection.tsx',
    'src/screens/hr/HrWorkspaceScreen.tsx',
  ] as const;

  it('enforces SPDX headers, zero forbidden workspace imports, zero em/en dashes, and #1210 Vy-only compliance', () => {
    for (const rel of stage44SrcFiles) {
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

    const leaveOtSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrLeaveOtView.tsx'),
      'utf8',
    );
    expect(leaveOtSrc).toContain("preview.kind === 'comp_off'");
    expect(leaveOtSrc).toContain('resolveHrCurrency(impact.currency, orgCurrency)');
    expect(leaveOtSrc).toContain('leaveSmartPreviewQuery.isError');

    const calendarCardSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrTeamLeaveCalendarCard.tsx'),
      'utf8',
    );
    expect(calendarCardSrc).toContain('outcome.value.processedCount');
    expect(calendarCardSrc).toContain('prevScopeRef');
    expect(calendarCardSrc).toContain('lastRefreshSignalRef');

    for (const rel of [
      'src/screens/hr/HrLeaveOtView.tsx',
      'src/screens/hr/HrTeamLeaveCalendarCard.tsx',
    ] as const) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src, `${rel} must not hardcode VND in money formatting`).not.toMatch(
        /format(?:Hr)?Money\([^)]*['"]VND['"]/,
      );
    }
  });

  it('uses shared minHeight: 48 primitives exclusively on Stage 44 UI screens (zero raw Pressable/Touchable*)', () => {
    const partsSrc = readFileSync(join(MOBILE_ROOT, 'src/ui/parts.tsx'), 'utf8');
    expect(partsSrc).toContain('minHeight: 48');

    for (const rel of sharedPrimitiveUiScreens) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src, `${rel} must use shared minHeight: 48 primitives`).not.toMatch(
        /<Pressable\b|<TouchableOpacity\b|<TouchableHighlight\b|<TouchableWithoutFeedback\b/,
      );
    }
  });

  it('maintains exact vi/en key and placeholder parity across Stage 44 i18n dictionaries', () => {
    for (const [name, dict] of [
      ['HR_LEAVE_CALENDAR_MESSAGES', HR_LEAVE_CALENDAR_MESSAGES],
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
    expect(tVi('hr.ops.feed.items.hr-leave-overlap-risk')).toContain('độ phủ');
    expect(tEn('hr.ops.feed.items.hr-leave-overlap-risk')).toContain('coverage');
    expect(tVi('hr.ops.feed.items.hr-leave-pending-overdue')).toContain('quá hạn');
    expect(tEn('hr.ops.feed.items.hr-leave-pending-overdue')).toContain('overdue');
    expect(tVi('hr.leaveCalendar.card.title')).toContain('Lịch nghỉ');
    expect(tEn('hr.leaveCalendar.card.title')).toContain('Calendar');
  });
});
