// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for mobile HR weekly shifts, Art. 109 open-shift eligibility gating, 1-step swaps,
// org-scope query keys, copy hygiene, and @ludy/kernel-contract Zod sync (issue #9618).

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { HR_SHIFTS_MESSAGES } from '../src/screens/hr/i18n-shifts.ts';
import {
  cancelHrSelfOpenClaim,
  cancelHrSelfShiftSwap,
  loadHrSelfOpenSlots,
  loadHrSelfShiftsWeek,
  submitHrSelfOpenClaim,
  submitHrSelfShiftSwap,
} from '../src/screens/hr/shifts-actions.ts';
import {
  addDaysToShiftDate,
  buildOpenClaimCancelInput,
  buildOpenClaimSubmitInput,
  buildOpenSlotsListInput,
  buildShiftsWeekListInput,
  buildShiftSwapCancelInput,
  buildShiftSwapSubmitInput,
  canCancelOpenClaim,
  canCancelShiftSwap,
  canClaimOpenSlot,
  classifyShiftsError,
  currentVietnamWeekStart,
  filterEligibleSwapPeers,
  filterPublishedAssignments,
  formatShiftTimeRange,
  hasActivePendingSwapForAssignment,
  HR_SHIFT_MIN_REST_HOURS,
  HR_SHIFT_OPEN_INELIGIBLE_REASONS,
  HR_SHIFT_OPEN_NOTE_MAX,
  HR_SHIFT_SWAP_REASON_MAX,
  hrShiftOpenSlotsQueryKey,
  hrShiftOpenSlotsScopeKey,
  hrShiftsQueryKey,
  hrShiftsScopeKey,
  isValidShiftDate,
  openClaimStatusBadgeTone,
  openClaimStatusMessageKey,
  openSlotIneligibleMessageKey,
  openSlotIneligibleTone,
  openSlotStatusBadgeTone,
  openSlotStatusMessageKey,
  shiftsFailureMessageKey,
  stepWeekStart,
  swapStatusBadgeTone,
  swapStatusMessageKey,
  weekdayIndexFromDate,
  weekdayMessageKey,
  weekEndDate,
  type HrSelfShiftOpenClaimResult,
  type HrSelfShiftOpenSlotListResult,
  type HrSelfShiftOpenSlotView,
  type HrSelfShiftsResult,
  type HrShiftAssignmentView,
  type HrShiftOpenIneligibleReason,
  type HrShiftSwapPeerOption,
  type HrShiftSwapView,
} from '../src/screens/hr/shifts-model.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface HrShiftsContractExports {
  HR_SHIFT_OPEN_INELIGIBLE_REASONS: readonly string[];
  HR_SHIFT_OPEN_NOTE_MAX: number;
  HR_SHIFT_SWAP_REASON_MAX: number;
  zHrSelfShiftsList: ContractSchema;
  zHrSelfShiftSwapSubmit: ContractSchema;
  zHrSelfShiftSwapCancel: ContractSchema;
  zHrSelfShiftOpenSlotList: ContractSchema;
  zHrSelfShiftOpenClaimSubmit: ContractSchema;
  zHrSelfShiftOpenClaimCancel: ContractSchema;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const EMP_SELF_ID = '00000000-0000-4000-8000-000000000101';
const EMP_PEER_ID = '00000000-0000-4000-8000-000000000102';
const ENTITY_ID = '00000000-0000-4000-8000-000000000201';
const DEPT_ID = '00000000-0000-4000-8000-000000000301';
const TEMPLATE_ID = '00000000-0000-4000-8000-000000000401';
const ASSIGN_ID_1 = '00000000-0000-4000-8000-000000000501';
const ASSIGN_ID_2 = '00000000-0000-4000-8000-000000000502';
const SLOT_ID_1 = '00000000-0000-4000-8000-000000000601';
const CLAIM_ID_1 = '00000000-0000-4000-8000-000000000701';
const SWAP_ID_1 = '00000000-0000-4000-8000-000000000801';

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

async function loadShiftsContract(): Promise<HrShiftsContractExports> {
  const url = resolvePackageEntry('packages/kernel-contract');
  return (await import(/* @vite-ignore */ url)) as HrShiftsContractExports;
}

function makeAssignment(overrides: Partial<HrShiftAssignmentView> = {}): HrShiftAssignmentView {
  return {
    id: ASSIGN_ID_1,
    legalEntityId: ENTITY_ID,
    employeeId: EMP_SELF_ID,
    employeeName: 'Nguyen Van An',
    departmentId: DEPT_ID,
    departmentName: 'Operations',
    shiftTemplateId: TEMPLATE_ID,
    shiftCode: 'CA_SANG',
    shiftName: 'Ca sang',
    startMinute: 360,
    endMinute: 840,
    breakMinutes: 0,
    graceLateMinutes: 15,
    graceEarlyMinutes: 15,
    crossesMidnight: false,
    workDate: '2026-12-14',
    note: null,
    publishStatus: 'published',
    publishedAt: '2026-12-10T08:00:00.000Z',
    updatedAt: '2026-12-10T08:00:00.000Z',
    ...overrides,
  };
}

function makeOpenSlot(overrides: Partial<HrSelfShiftOpenSlotView> = {}): HrSelfShiftOpenSlotView {
  return {
    id: SLOT_ID_1,
    legalEntityId: ENTITY_ID,
    departmentId: DEPT_ID,
    departmentName: 'Operations',
    shiftTemplateId: TEMPLATE_ID,
    shiftCode: 'CA_CHIEU',
    shiftName: 'Ca chieu',
    startMinute: 840,
    endMinute: 1320,
    breakMinutes: 0,
    crossesMidnight: false,
    workDate: '2026-12-15',
    slotsNeeded: 2,
    remainingSlots: 1,
    status: 'open',
    note: 'Peak coverage',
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
    id: SWAP_ID_1,
    legalEntityId: ENTITY_ID,
    requesterEmployeeId: EMP_SELF_ID,
    requesterName: 'Nguyen Van An',
    targetEmployeeId: EMP_PEER_ID,
    targetName: 'Tran Thi Binh',
    requesterAssignmentId: ASSIGN_ID_1,
    requesterShiftCode: 'CA_SANG',
    requesterShiftName: 'Ca sang',
    targetAssignmentId: ASSIGN_ID_2,
    targetShiftCode: 'CA_CHIEU',
    targetShiftName: 'Ca chieu',
    departmentId: DEPT_ID,
    departmentName: 'Operations',
    workDate: '2026-12-14',
    reason: 'Family appointment',
    status: 'pending',
    decidedBy: null,
    decidedAt: null,
    decisionNote: null,
    createdAt: '2026-12-13T08:00:00.000Z',
    updatedAt: '2026-12-13T08:00:00.000Z',
    ...overrides,
  };
}

function makePeer(overrides: Partial<HrShiftSwapPeerOption> = {}): HrShiftSwapPeerOption {
  return {
    id: EMP_PEER_ID,
    displayName: 'Tran Thi Binh',
    departmentId: DEPT_ID,
    departmentName: 'Operations',
    ...overrides,
  };
}

describe('Week navigation, date helpers, and shift formatting', () => {
  it('validates calendar dates and computes Monday week boundaries accurately', () => {
    expect(isValidShiftDate('2026-12-14')).toBe(true);
    expect(isValidShiftDate('2026-02-30')).toBe(false);
    expect(isValidShiftDate('not-a-date')).toBe(false);

    // 2026-12-17 is Thursday -> Monday is 2026-12-14
    expect(currentVietnamWeekStart(new Date('2026-12-17T03:00:00Z'))).toBe('2026-12-14');
    // Late UTC day crosses into next Vietnam day (UTC+7): 2026-12-20T18:00:00Z -> 2026-12-21T01:00+07 (Monday)
    expect(currentVietnamWeekStart(new Date('2026-12-20T18:00:00Z'))).toBe('2026-12-21');

    expect(stepWeekStart('2026-12-17', 0)).toBe('2026-12-14');
    expect(stepWeekStart('2026-12-14', 1)).toBe('2026-12-21');
    expect(stepWeekStart('2026-12-14', -1)).toBe('2026-12-07');
    expect(stepWeekStart('2020-01-06', -1)).toBe('2020-01-06');
    expect(stepWeekStart('2100-12-27', 1)).toBe('2100-12-27');

    expect(weekEndDate('2026-12-14')).toBe('2026-12-20');
    expect(addDaysToShiftDate('2026-12-30', 3)).toBe('2027-01-02');
    expect(weekdayIndexFromDate('2026-12-14')).toBe(1);
    expect(weekdayIndexFromDate('2026-12-20')).toBe(0);
    expect(weekdayIndexFromDate('2026-02-30')).toBeNull();
    expect(weekdayMessageKey(1)).toBe('hr.shifts.weekday.1');
    expect(weekdayMessageKey(0)).toBe('hr.shifts.weekday.0');
  });

  it('formats day and overnight shift windows and filters strictly to published assignments', () => {
    expect(formatShiftTimeRange(480, 1020, false)).toBe('08:00 - 17:00');
    expect(formatShiftTimeRange(1320, 360, true)).toBe('22:00 - 06:00 (+1)');

    const draft = makeAssignment({
      id: ASSIGN_ID_2,
      workDate: '2026-12-14',
      publishStatus: 'draft',
      publishedAt: null,
    });
    const later = makeAssignment({
      id: ASSIGN_ID_1,
      workDate: '2026-12-16',
      startMinute: 840,
      publishStatus: 'published',
    });
    const earlier = makeAssignment({
      id: '00000000-0000-4000-8000-000000000503',
      workDate: '2026-12-14',
      startMinute: 360,
      publishStatus: 'published',
    });

    const filtered = filterPublishedAssignments([later, draft, earlier]);
    expect(filtered.map((a) => a.id)).toEqual([earlier.id, later.id]);
    expect(filtered.every((a) => a.publishStatus === 'published')).toBe(true);
  });
});

describe('Open shift eligibility (Labor Code Art. 109 & overlaps) and claim guards', () => {
  it('enforces !slot.eligible, ended status, capacity, and active claim blocking', () => {
    expect(HR_SHIFT_MIN_REST_HOURS).toBe(12);

    const eligibleSlot = makeOpenSlot();
    expect(canClaimOpenSlot(eligibleSlot, 'active')).toBe(true);
    expect(canClaimOpenSlot(eligibleSlot, 'ended')).toBe(false);
    expect(canClaimOpenSlot(eligibleSlot, null)).toBe(false);

    const shortRestSlot = makeOpenSlot({
      eligible: false,
      ineligibleReason: 'short_rest',
    });
    expect(canClaimOpenSlot(shortRestSlot, 'active')).toBe(false);
    expect(openSlotIneligibleTone('short_rest')).toBe('danger');
    expect(openSlotIneligibleMessageKey('short_rest')).toBe('hr.shifts.open.ineligible.short_rest');

    const zeroRemaining = makeOpenSlot({ remainingSlots: 0 });
    expect(canClaimOpenSlot(zeroRemaining, 'active')).toBe(false);

    const closedSlot = makeOpenSlot({ status: 'closed' });
    expect(canClaimOpenSlot(closedSlot, 'active')).toBe(false);

    const pendingClaimSlot = makeOpenSlot({
      claimId: CLAIM_ID_1,
      claimStatus: 'pending',
      eligible: false,
      ineligibleReason: 'already_claimed',
    });
    expect(canClaimOpenSlot(pendingClaimSlot, 'active')).toBe(false);
    expect(canCancelOpenClaim(pendingClaimSlot)).toBe(true);

    const approvedClaimSlot = makeOpenSlot({
      claimId: CLAIM_ID_1,
      claimStatus: 'approved',
      eligible: false,
      ineligibleReason: 'already_claimed',
    });
    expect(canCancelOpenClaim(approvedClaimSlot)).toBe(false);

    const rejectedClaimSlot = makeOpenSlot({
      claimId: CLAIM_ID_1,
      claimStatus: 'rejected',
      eligible: true,
      ineligibleReason: null,
    });
    expect(canCancelOpenClaim(rejectedClaimSlot)).toBe(false);
    expect(canClaimOpenSlot(rejectedClaimSlot, 'active')).toBe(true);
  });

  it('maps every ineligibleReason, slot status, claim status, and swap status cleanly', () => {
    const reasonKeys = new Set<string>();
    for (const reason of HR_SHIFT_OPEN_INELIGIBLE_REASONS) {
      const key = openSlotIneligibleMessageKey(reason);
      reasonKeys.add(key);
      expect(HR_SHIFTS_MESSAGES.vi[key as keyof typeof HR_SHIFTS_MESSAGES.vi]).toBeTruthy();
      expect(HR_SHIFTS_MESSAGES.en[key as keyof typeof HR_SHIFTS_MESSAGES.en]).toBeTruthy();
      expect(['danger', 'warn', 'info']).toContain(openSlotIneligibleTone(reason));
    }
    expect(reasonKeys.size).toBe(HR_SHIFT_OPEN_INELIGIBLE_REASONS.length);

    expect(openSlotStatusMessageKey('open')).toBe('hr.shifts.open.slotStatus.open');
    expect(openSlotStatusBadgeTone('open')).toBe('success');
    expect(openSlotStatusBadgeTone('filled')).toBe('info');
    expect(openSlotStatusBadgeTone('closed')).toBe('warn');
    expect(openSlotStatusBadgeTone('cancelled')).toBe('danger');

    expect(openClaimStatusMessageKey('pending')).toBe('hr.shifts.open.claimStatus.pending');
    expect(openClaimStatusBadgeTone('approved')).toBe('success');
    expect(openClaimStatusBadgeTone('pending')).toBe('warn');
    expect(openClaimStatusBadgeTone('rejected')).toBe('danger');
    expect(openClaimStatusBadgeTone('cancelled')).toBe('info');

    expect(swapStatusMessageKey('pending')).toBe('hr.shifts.swap.status.pending');
    expect(swapStatusBadgeTone('approved')).toBe('success');
    expect(swapStatusBadgeTone('pending')).toBe('warn');
    expect(swapStatusBadgeTone('rejected')).toBe('danger');
    expect(swapStatusBadgeTone('cancelled')).toBe('info');
  });
});

describe('1-step shift swaps validation, peer filtering, and error classification', () => {
  it('excludes self from peer candidates and restricts swap cancel to pending requester', () => {
    const peers = filterEligibleSwapPeers(
      [makePeer({ id: EMP_SELF_ID, displayName: 'Self' }), makePeer()],
      EMP_SELF_ID,
    );
    expect(peers.map((p) => p.id)).toEqual([EMP_PEER_ID]);

    const ownPending = makeSwap({ status: 'pending', requesterEmployeeId: EMP_SELF_ID });
    const incomingPending = makeSwap({
      status: 'pending',
      requesterEmployeeId: EMP_PEER_ID,
      targetEmployeeId: EMP_SELF_ID,
    });
    const ownApproved = makeSwap({ status: 'approved', requesterEmployeeId: EMP_SELF_ID });

    expect(canCancelShiftSwap(ownPending, EMP_SELF_ID)).toBe(true);
    expect(canCancelShiftSwap(incomingPending, EMP_SELF_ID)).toBe(false);
    expect(canCancelShiftSwap(ownApproved, EMP_SELF_ID)).toBe(false);
    expect(canCancelShiftSwap(ownPending, null)).toBe(false);

    expect(hasActivePendingSwapForAssignment([ownPending], ASSIGN_ID_1)).toBe(true);
    expect(hasActivePendingSwapForAssignment([ownApproved], ASSIGN_ID_1)).toBe(false);
  });

  it('validates and trims open claim and 1-step swap inputs before RPC', () => {
    expect(buildShiftsWeekListInput('2026-12-14')).toEqual({ weekStart: '2026-12-14' });
    expect(buildShiftsWeekListInput('2026-02-30')).toEqual({});
    expect(buildOpenSlotsListInput(' 2026-12-14 ')).toEqual({ weekStart: '2026-12-14' });
    expect(buildOpenSlotsListInput(null)).toEqual({});

    expect(buildOpenClaimSubmitInput({ openSlotId: '  ' })).toEqual({
      ok: false,
      reason: 'not-found',
    });
    expect(
      buildOpenClaimSubmitInput({
        openSlotId: SLOT_ID_1,
        note: 'a'.repeat(HR_SHIFT_OPEN_NOTE_MAX + 1),
      }),
    ).toEqual({
      ok: false,
      reason: 'claim-note-too-long',
    });
    expect(buildOpenClaimSubmitInput({ openSlotId: SLOT_ID_1, note: '   ' })).toEqual({
      ok: true,
      payload: { openSlotId: SLOT_ID_1, note: null },
    });
    expect(buildOpenClaimSubmitInput({ openSlotId: SLOT_ID_1, note: '  Ready to cover  ' })).toEqual({
      ok: true,
      payload: { openSlotId: SLOT_ID_1, note: 'Ready to cover' },
    });
    expect(buildOpenClaimCancelInput('')).toEqual({ ok: false, reason: 'not-found' });
    expect(buildOpenClaimCancelInput(CLAIM_ID_1)).toEqual({
      ok: true,
      payload: { claimId: CLAIM_ID_1 },
    });

    expect(
      buildShiftSwapSubmitInput({
        requesterAssignmentId: '',
        targetEmployeeId: EMP_PEER_ID,
        selfEmployeeId: EMP_SELF_ID,
      }),
    ).toEqual({ ok: false, reason: 'assignment-required' });
    expect(
      buildShiftSwapSubmitInput({
        requesterAssignmentId: ASSIGN_ID_1,
        targetEmployeeId: '',
        selfEmployeeId: EMP_SELF_ID,
      }),
    ).toEqual({ ok: false, reason: 'peer-required' });
    expect(
      buildShiftSwapSubmitInput({
        requesterAssignmentId: ASSIGN_ID_1,
        targetEmployeeId: EMP_SELF_ID,
        selfEmployeeId: EMP_SELF_ID,
      }),
    ).toEqual({ ok: false, reason: 'same-employee' });
    expect(
      buildShiftSwapSubmitInput({
        requesterAssignmentId: ASSIGN_ID_1,
        targetEmployeeId: EMP_PEER_ID,
        selfEmployeeId: EMP_SELF_ID,
        reason: 'x'.repeat(HR_SHIFT_SWAP_REASON_MAX + 1),
      }),
    ).toEqual({ ok: false, reason: 'swap-reason-too-long' });
    expect(
      buildShiftSwapSubmitInput({
        requesterAssignmentId: ASSIGN_ID_1,
        targetEmployeeId: EMP_PEER_ID,
        selfEmployeeId: EMP_SELF_ID,
        reason: '  Medical visit  ',
      }),
    ).toEqual({
      ok: true,
      payload: {
        requesterAssignmentId: ASSIGN_ID_1,
        targetEmployeeId: EMP_PEER_ID,
        reason: 'Medical visit',
      },
    });
    expect(buildShiftSwapCancelInput(' ')).toEqual({ ok: false, reason: 'not-found' });
    expect(buildShiftSwapCancelInput(SWAP_ID_1)).toEqual({
      ok: true,
      payload: { swapId: SWAP_ID_1 },
    });
  });

  it('classifies all shift swap, open claim, ended employee, and scope errors', () => {
    const cases: Array<[string, number, string, string]> = [
      ['HR_SHIFT_SWAP_SAME_EMPLOYEE', 422, 'same-employee', 'hr.shifts.error.sameEmployee'],
      ['HR_SHIFT_SWAP_IDENTICAL_SHIFT', 422, 'identical-shift', 'hr.shifts.error.identicalShift'],
      [
        'HR_SHIFT_SWAP_DUPLICATE_PENDING',
        409,
        'duplicate-pending-swap',
        'hr.shifts.error.duplicatePendingSwap',
      ],
      ['HR_SHIFT_SWAP_NOT_PENDING', 409, 'swap-not-pending', 'hr.shifts.error.swapNotPending'],
      ['HR_SHIFT_OPEN_CLAIM_INELIGIBLE', 409, 'claim-ineligible', 'hr.shifts.error.claimIneligible'],
      ['HR_SHIFT_OPEN_CLAIM_DUPLICATE', 409, 'claim-duplicate', 'hr.shifts.error.claimDuplicate'],
      ['HR_SHIFT_OPEN_SLOT_NOT_OPEN', 409, 'slot-not-open', 'hr.shifts.error.slotNotOpen'],
      ['HR_SHIFT_OPEN_CLAIM_CAPACITY_FULL', 409, 'slot-not-open', 'hr.shifts.error.slotNotOpen'],
      ['HR_SHIFT_OPEN_CLAIM_NOT_PENDING', 409, 'claim-not-pending', 'hr.shifts.error.claimNotPending'],
      ['HR_SHIFT_TEMPLATE_ARCHIVED', 409, 'template-archived', 'hr.shifts.error.templateArchived'],
      ['HR_EMPLOYEE_ENDED', 409, 'employee-ended', 'hr.shifts.employeeEnded'],
      ['HR_EMPLOYEE_ERASED', 409, 'employee-ended', 'hr.shifts.employeeEnded'],
    ];

    for (const [code, status, expectedReason, expectedKey] of cases) {
      const classified = classifyShiftsError({ code, status, message: code });
      expect(classified.reason, code).toBe(expectedReason);
      expect(shiftsFailureMessageKey(classified.reason), code).toBe(expectedKey);
    }

    expect(shiftsFailureMessageKey('forbidden')).toBe('hr.error.viewer');
    expect(shiftsFailureMessageKey('forbidden', { isMutation: true })).toBe(
      'hr.shifts.error.actionForbidden',
    );
  });
});

describe('Typed @ludy/client shift actions', () => {
  it('routes all 6 shift self-service RPC calls and handles offline and auth hooks', async () => {
    const listShifts = vi.fn<() => Promise<HrSelfShiftsResult>>().mockResolvedValue({
      employeeId: EMP_SELF_ID,
      legalEntityId: ENTITY_ID,
      departmentId: DEPT_ID,
      weekStart: '2026-12-14',
      weekEnd: '2026-12-20',
      assignments: [makeAssignment()],
      peerCandidates: [makePeer()],
      swaps: [makeSwap()],
    });
    const listOpenSlots = vi.fn<() => Promise<HrSelfShiftOpenSlotListResult>>().mockResolvedValue({
      employeeId: EMP_SELF_ID,
      legalEntityId: ENTITY_ID,
      departmentId: DEPT_ID,
      weekStart: '2026-12-14',
      weekEnd: '2026-12-20',
      slots: [makeOpenSlot()],
    });
    const claimResult: HrSelfShiftOpenClaimResult = {
      id: CLAIM_ID_1,
      legalEntityId: ENTITY_ID,
      openSlotId: SLOT_ID_1,
      employeeId: EMP_SELF_ID,
      status: 'pending',
      note: 'Happy to cover',
      reviewedBy: null,
      reviewedAt: null,
      reviewNote: null,
      createdAt: '2026-12-14T02:00:00.000Z',
      updatedAt: '2026-12-14T02:00:00.000Z',
    };
    const submitOpenClaim = vi.fn<() => Promise<HrSelfShiftOpenClaimResult>>().mockResolvedValue(claimResult);
    const cancelOpenClaim = vi
      .fn<() => Promise<HrSelfShiftOpenClaimResult>>()
      .mockResolvedValue({ ...claimResult, status: 'cancelled' });
    const swapSubmit = vi.fn<() => Promise<HrShiftSwapView>>().mockResolvedValue(makeSwap());
    const swapCancel = vi
      .fn<() => Promise<HrShiftSwapView>>()
      .mockResolvedValue(makeSwap({ status: 'cancelled' }));

    const client = {
      hr: {
        self: {
          shifts: {
            list: listShifts,
            swapSubmit,
            swapCancel,
            openSlots: { list: listOpenSlots },
            openClaims: { submit: submitOpenClaim, cancel: cancelOpenClaim },
          },
        },
      },
    } as unknown as LudyClient;

    expect((await loadHrSelfShiftsWeek({ client, isOffline: true })).ok).toBe(false);
    expect(listShifts).not.toHaveBeenCalled();

    const weekRes = await loadHrSelfShiftsWeek({ client }, { weekStart: '2026-12-14' });
    expect(weekRes.ok).toBe(true);
    expect(listShifts).toHaveBeenCalledWith({ weekStart: '2026-12-14' });

    const slotsRes = await loadHrSelfOpenSlots({ client }, { weekStart: '2026-12-14' });
    expect(slotsRes.ok).toBe(true);
    expect(listOpenSlots).toHaveBeenCalledWith({ weekStart: '2026-12-14' });

    const claimRes = await submitHrSelfOpenClaim(
      { client },
      { openSlotId: SLOT_ID_1, note: '  Happy to cover  ' },
    );
    expect(claimRes.ok).toBe(true);
    expect(submitOpenClaim).toHaveBeenCalledWith({
      openSlotId: SLOT_ID_1,
      note: 'Happy to cover',
    });

    const cancelClaimRes = await cancelHrSelfOpenClaim({ client }, CLAIM_ID_1);
    expect(cancelClaimRes.ok).toBe(true);
    expect(cancelOpenClaim).toHaveBeenCalledWith({ claimId: CLAIM_ID_1 });

    const swapRes = await submitHrSelfShiftSwap(
      { client },
      {
        requesterAssignmentId: ASSIGN_ID_1,
        targetEmployeeId: EMP_PEER_ID,
        selfEmployeeId: EMP_SELF_ID,
        reason: '  Medical visit  ',
      },
    );
    expect(swapRes.ok).toBe(true);
    expect(swapSubmit).toHaveBeenCalledWith({
      requesterAssignmentId: ASSIGN_ID_1,
      targetEmployeeId: EMP_PEER_ID,
      reason: 'Medical visit',
    });

    const cancelSwapRes = await cancelHrSelfShiftSwap({ client }, SWAP_ID_1);
    expect(cancelSwapRes.ok).toBe(true);
    expect(swapCancel).toHaveBeenCalledWith({ swapId: SWAP_ID_1 });

    const onKernelError = vi.fn();
    submitOpenClaim.mockRejectedValueOnce({ status: 401, code: 'UNAUTHORIZED', message: 'Expired' });
    const authErr = await submitHrSelfOpenClaim(
      { client, onKernelError },
      { openSlotId: SLOT_ID_1 },
    );
    expect(authErr.ok).toBe(false);
    if (!authErr.ok) expect(authErr.reason).toBe('auth');
    expect(onKernelError).toHaveBeenCalledTimes(1);
  });
});

describe('Org-scope safety, UI wiring, hygiene, and @ludy/kernel-contract Zod sync', () => {
  it('isolates and purges shift and open-slot queries by org scope and on global hr purge', async () => {
    const qc = new QueryClient();
    const server = 'https://ludy.example.com';
    const orgA = 'acme-a';
    const orgB = 'acme-b';
    const uid = EMP_SELF_ID;

    expect(hrShiftsScopeKey(server, orgA)).toEqual(['hr', 'shifts', server, orgA]);
    expect(hrShiftOpenSlotsScopeKey(server, orgA)).toEqual(['hr', 'shift-open-slots', server, orgA]);

    const keyShiftsA = hrShiftsQueryKey(server, orgA, uid, '2026-12-14');
    const keySlotsA = hrShiftOpenSlotsQueryKey(server, orgA, uid, '2026-12-14');
    const keyShiftsB = hrShiftsQueryKey(server, orgB, uid, '2026-12-14');
    const keySlotsB = hrShiftOpenSlotsQueryKey(server, orgB, uid, '2026-12-14');

    qc.setQueryData(keyShiftsA, { ok: true });
    qc.setQueryData(keySlotsA, { ok: true });
    qc.setQueryData(keyShiftsB, { ok: true });
    qc.setQueryData(keySlotsB, { ok: true });

    await qc.invalidateQueries({ queryKey: hrShiftsScopeKey(server, orgA) });
    await qc.invalidateQueries({ queryKey: hrShiftOpenSlotsScopeKey(server, orgA) });
    expect(qc.getQueryState(keyShiftsA)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(keySlotsA)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(keyShiftsB)?.isInvalidated).toBe(false);
    expect(qc.getQueryState(keySlotsB)?.isInvalidated).toBe(false);

    qc.removeQueries({ queryKey: hrShiftsScopeKey(server, orgA) });
    qc.removeQueries({ queryKey: hrShiftOpenSlotsScopeKey(server, orgA) });
    expect(qc.getQueryData(keyShiftsA)).toBeUndefined();
    expect(qc.getQueryData(keySlotsA)).toBeUndefined();
    expect(qc.getQueryData(keyShiftsB)).toEqual({ ok: true });
    expect(qc.getQueryData(keySlotsB)).toEqual({ ok: true });

    qc.removeQueries({ queryKey: ['hr'] });
    expect(qc.getQueryData(keyShiftsB)).toBeUndefined();
    expect(qc.getQueryData(keySlotsB)).toBeUndefined();
    qc.clear();
  });

  it('wires shifts tab cleanly and enforces mobile package, i18n, and hygiene invariants', () => {
    const workspaceSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrWorkspaceScreen.tsx'),
      'utf8',
    );
    expect(workspaceSrc).toContain("id: 'shifts'");
    expect(workspaceSrc).toContain('HrShiftsView');
    expect(workspaceSrc).toContain("['hr', 'shifts', serverUrl, orgSlug]");
    expect(workspaceSrc).toContain("['hr', 'shift-open-slots', serverUrl, orgSlug]");

    const viewSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrShiftsView.tsx'),
      'utf8',
    );
    expect(viewSrc).toContain('inFlightRef');
    expect(viewSrc).toContain('isTenantScopeCurrent');
    expect(viewSrc).toContain('isScopeActive');
    expect(viewSrc).toContain('canClaimOpenSlot');
    expect(viewSrc).toContain('canCancelShiftSwap');
    expect(viewSrc).not.toContain('swapAccept');

    for (const rel of [
      'src/screens/hr/shifts-model.ts',
      'src/screens/hr/shifts-actions.ts',
      'src/screens/hr/HrShiftsView.tsx',
      'src/screens/hr/i18n-shifts.ts',
    ]) {
      const content = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      const codeOnly = content
        .split('\n')
        .filter((line) => !line.trim().startsWith('//'))
        .join('\n');
      expect(content.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), rel).toBe(true);
      expect(content, rel).not.toMatch(/[\u2014\u2013]/);
      expect(content, rel).not.toMatch(/@ludy\/kernel-contract|@ludy\/l10n-vn/);
      expect(content, rel).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(content, rel).not.toMatch(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      );
      expect(codeOnly, rel).not.toMatch(
        /AsyncStorage|localStorage|expo-secure-store|expo-file-system|WebView|Linking\.openURL/,
      );
      expect(codeOnly, rel).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly/i);
    }

    expect(Object.keys(HR_SHIFTS_MESSAGES.vi).sort()).toEqual(
      Object.keys(HR_SHIFTS_MESSAGES.en).sort(),
    );
    for (const key of Object.keys(HR_SHIFTS_MESSAGES.vi) as Array<
      keyof typeof HR_SHIFTS_MESSAGES.vi
    >) {
      const viMsg = HR_SHIFTS_MESSAGES.vi[key];
      const enMsg = HR_SHIFTS_MESSAGES.en[key];
      expect(viMsg, `vi.${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(enMsg, `en.${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(viMsg, `vi.${key}`).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly/i);
      expect(enMsg, `en.${key}`).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly/i);
      expect(viMsg.match(/\{\w+\}/g)?.sort() ?? [], key).toEqual(
        enMsg.match(/\{\w+\}/g)?.sort() ?? [],
      );
    }
  });

  it('validates built RPC payloads and enum constants against @ludy/kernel-contract Zod schemas', async () => {
    const contract = await loadShiftsContract();

    expect([...HR_SHIFT_OPEN_INELIGIBLE_REASONS].sort()).toEqual(
      [...contract.HR_SHIFT_OPEN_INELIGIBLE_REASONS].sort(),
    );
    expect(HR_SHIFT_OPEN_NOTE_MAX).toBe(contract.HR_SHIFT_OPEN_NOTE_MAX);
    expect(HR_SHIFT_SWAP_REASON_MAX).toBe(contract.HR_SHIFT_SWAP_REASON_MAX);

    expect(
      contract.zHrSelfShiftsList.safeParse(buildShiftsWeekListInput('2026-12-14')).success,
    ).toBe(true);
    expect(contract.zHrSelfShiftsList.safeParse(buildShiftsWeekListInput(null)).success).toBe(true);

    expect(
      contract.zHrSelfShiftOpenSlotList.safeParse(buildOpenSlotsListInput('2026-12-14')).success,
    ).toBe(true);
    expect(
      contract.zHrSelfShiftOpenSlotList.safeParse(buildOpenSlotsListInput(undefined)).success,
    ).toBe(true);

    const claimWithNote = buildOpenClaimSubmitInput({
      openSlotId: SLOT_ID_1,
      note: 'Can cover afternoon shift',
    });
    expect(claimWithNote.ok).toBe(true);
    if (claimWithNote.ok) {
      expect(contract.zHrSelfShiftOpenClaimSubmit.safeParse(claimWithNote.payload).success).toBe(
        true,
      );
    }

    const claimWithoutNote = buildOpenClaimSubmitInput({ openSlotId: SLOT_ID_1, note: '   ' });
    expect(claimWithoutNote.ok).toBe(true);
    if (claimWithoutNote.ok) {
      expect(contract.zHrSelfShiftOpenClaimSubmit.safeParse(claimWithoutNote.payload).success).toBe(
        true,
      );
    }

    const claimCancel = buildOpenClaimCancelInput(CLAIM_ID_1);
    expect(claimCancel.ok).toBe(true);
    if (claimCancel.ok) {
      expect(contract.zHrSelfShiftOpenClaimCancel.safeParse(claimCancel.payload).success).toBe(
        true,
      );
    }

    const swapWithReason = buildShiftSwapSubmitInput({
      requesterAssignmentId: ASSIGN_ID_1,
      targetEmployeeId: EMP_PEER_ID,
      selfEmployeeId: EMP_SELF_ID,
      reason: 'Doctor appointment',
    });
    expect(swapWithReason.ok).toBe(true);
    if (swapWithReason.ok) {
      expect(contract.zHrSelfShiftSwapSubmit.safeParse(swapWithReason.payload).success).toBe(true);
    }

    const swapWithoutReason = buildShiftSwapSubmitInput({
      requesterAssignmentId: ASSIGN_ID_1,
      targetEmployeeId: EMP_PEER_ID,
      selfEmployeeId: EMP_SELF_ID,
    });
    expect(swapWithoutReason.ok).toBe(true);
    if (swapWithoutReason.ok) {
      expect(contract.zHrSelfShiftSwapSubmit.safeParse(swapWithoutReason.payload).success).toBe(
        true,
      );
    }

    const swapCancel = buildShiftSwapCancelInput(SWAP_ID_1);
    expect(swapCancel.ok).toBe(true);
    if (swapCancel.ok) {
      expect(contract.zHrSelfShiftSwapCancel.safeParse(swapCancel.payload).success).toBe(true);
    }

    // Confirm every HrShiftOpenIneligibleReason constant is accepted by contract enum
    for (const reason of HR_SHIFT_OPEN_INELIGIBLE_REASONS as readonly HrShiftOpenIneligibleReason[]) {
      expect(contract.HR_SHIFT_OPEN_INELIGIBLE_REASONS).toContain(reason);
    }
  });
});
