// SPDX-License-Identifier: AGPL-3.0-only
// Stage 37 S37-4 (#9730): Cross-channel Mobile HR push deep-link and biometric payslip gate regression tests.
// Verifies tapping hr.payslip_published routes to HrPayslipsView with createPayslipGate strictly 'locked' and
// zero payslip RPC calls before local biometric unlock, plus safe resolution, orgSlug mismatch rejection,
// and malformed URL/UUID rejection for all 5 hr.* push kinds.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LudyClient } from '@ludy/client';
import { describe, expect, it, vi } from 'vitest';
import { parseNativePushRoute, type HrDeepLinkRoute } from '../src/push/deep-link.ts';
import { resolveHrDeepLinkTarget } from '../src/screens/hr/attendance-ext-model.ts';
import { createPayslipGate, purgePayslipQueries } from '../src/screens/hr/payslip-gate.ts';
import {
  loadHrSelfHub,
  loadHrSelfHubAiStatus,
  loadHrSelfPayslipDetail,
  loadHrSelfPayslipReceipts,
  loadHrSelfPayslipsList,
} from '../src/screens/hr/payslips-actions.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const PERIOD_ID = '01950000-0000-7000-8000-000000001101';
const RUN_ID = '01950000-0000-7000-8000-000000002202';
const LINE_ID = '01950000-0000-7000-8000-000000003303';
const SCOPE_KEY = 'https://app.ludy.vn:cong-ty-a:user-1';

function createSpyPayslipClient() {
  const list = vi.fn().mockResolvedValue([]);
  const get = vi.fn().mockResolvedValue({});
  const receipts = vi.fn().mockResolvedValue([]);
  const hubRead = vi.fn().mockResolvedValue({});
  const hubAiStatus = vi.fn().mockResolvedValue({});
  const client = {
    hr: {
      self: {
        payslips: { list, get, receipts },
        hub: { read: hubRead, aiStatus: hubAiStatus },
      },
    },
  } as unknown as LudyClient;
  return { client, list, get, receipts, hubRead, hubAiStatus };
}

describe('HR Stage 37 S37-4 mobile push deep-link and biometric payslip lock (#9730)', () => {
  it('routes hr.payslip_published push tap to HrPayslipsView with createPayslipGate strictly locked and 0 payslip RPC calls before biometric unlock', async () => {
    // 1. Both path-bearing payload (as sent by buildNativePushPayload) and kind-only payload resolve to tab: 'payslips'.
    const fromPath = parseNativePushRoute({
      kind: 'hr.payslip_published',
      orgSlug: 'Cong-Ty-A',
      subjectId: RUN_ID.toUpperCase(),
      path: `/Cong-Ty-A/hr/my?tab=payslips&runId=${RUN_ID.toUpperCase()}`,
    });
    expect(fromPath).toEqual({
      kind: 'hr',
      orgSlug: 'cong-ty-a',
      tab: 'payslips',
      runId: RUN_ID,
    });

    const fromKindFallback = parseNativePushRoute({
      kind: 'hr.payslip_published',
      orgSlug: 'cong-ty-a',
      subjectId: RUN_ID,
    });
    expect(fromKindFallback).toEqual(fromPath);

    const target = resolveHrDeepLinkTarget({
      route: fromPath as HrDeepLinkRoute,
      activeOrgSlug: 'cong-ty-a',
      canOpenAttendance: true,
      canOpenTeam: false,
    });
    expect(target).toEqual({
      tab: 'payslips',
      attendanceSection: null,
      timesheetPeriodId: null,
    });

    // 2. createPayslipGate starts strictly 'locked', blocking ALL payslip and hub RPC calls until biometric unlock succeeds.
    const removedQueries: unknown[] = [];
    const cancelledQueries: unknown[] = [];
    const fakeQc = {
      cancelQueries: vi.fn(async (arg: unknown) => {
        cancelledQueries.push(arg);
      }),
      removeQueries: vi.fn((arg: unknown) => {
        removedQueries.push(arg);
      }),
    };

    const authenticate = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    const level = vi.fn().mockResolvedValue('biometric' as const);
    const gate = createPayslipGate({
      authenticate,
      level,
      purgeQueries: () => purgePayslipQueries(fakeQc),
    });

    expect(gate.snapshot()).toEqual({
      status: 'locked',
      scopeKey: null,
      lockReason: 'initial',
      lastError: null,
    });

    const spies = createSpyPayslipClient();
    const deps = {
      client: spies.client,
      isOffline: false,
      isGateUnlocked: () => gate.snapshot().status === 'unlocked' && gate.snapshot().scopeKey === SCOPE_KEY,
    };

    // Before unlock: every payslip/hub RPC helper refuses locally with 'biometric-locked' and makes 0 network calls.
    expect(await loadHrSelfPayslipsList(deps)).toEqual({ ok: false, reason: 'biometric-locked' });
    expect(await loadHrSelfPayslipDetail(deps, LINE_ID)).toEqual({ ok: false, reason: 'biometric-locked' });
    expect(await loadHrSelfPayslipReceipts(deps)).toEqual({ ok: false, reason: 'biometric-locked' });
    expect(await loadHrSelfHub(deps, 2026)).toEqual({ ok: false, reason: 'biometric-locked' });
    expect(await loadHrSelfHubAiStatus(deps)).toEqual({ ok: false, reason: 'biometric-locked' });

    expect(spies.list).not.toHaveBeenCalled();
    expect(spies.get).not.toHaveBeenCalled();
    expect(spies.receipts).not.toHaveBeenCalled();
    expect(spies.hubRead).not.toHaveBeenCalled();
    expect(spies.hubAiStatus).not.toHaveBeenCalled();

    // Cancelled biometric prompt keeps gate strictly 'locked' and still makes 0 RPC calls.
    expect(await gate.unlock(SCOPE_KEY, 'Unlock payslips')).toEqual({
      ok: false,
      reason: 'biometric-cancelled',
    });
    expect(gate.snapshot().status).toBe('locked');
    expect(await loadHrSelfPayslipsList(deps)).toEqual({ ok: false, reason: 'biometric-locked' });
    expect(spies.list).not.toHaveBeenCalled();

    // Successful biometric unlock transitions to 'unlocked' and permits payslip RPCs.
    expect(await gate.unlock(SCOPE_KEY, 'Unlock payslips')).toEqual({ ok: true });
    expect(gate.snapshot().status).toBe('unlocked');
    expect(await loadHrSelfPayslipsList(deps)).toEqual({ ok: true, value: [] });
    expect(spies.list).toHaveBeenCalledTimes(1);

    // Backgrounding immediately re-locks and purges memory queries.
    gate.syncContext({
      scopeKey: SCOPE_KEY,
      isActiveTab: true,
      isAppActive: false,
      isBackgrounded: true,
      isSessionActive: true,
    });
    expect(gate.snapshot().status).toBe('locked');
    expect(removedQueries.length).toBeGreaterThanOrEqual(2);
    expect(cancelledQueries.length).toBeGreaterThanOrEqual(2);
    expect(await loadHrSelfPayslipsList(deps)).toEqual({ ok: false, reason: 'biometric-locked' });
    expect(spies.list).toHaveBeenCalledTimes(1);

    // Org-switch immediately re-locks and purges memory queries too.
    expect(await gate.unlock(SCOPE_KEY, 'Unlock payslips')).toEqual({ ok: true });
    expect(gate.snapshot().status).toBe('unlocked');
    const removedBeforeOrgSwitch = removedQueries.length;
    gate.syncContext({
      scopeKey: 'https://app.ludy.vn:cong-ty-b:user-1',
      isActiveTab: true,
      isAppActive: true,
      isBackgrounded: false,
      isSessionActive: true,
    });
    expect(gate.snapshot().status).toBe('locked');
    expect(removedQueries.length).toBeGreaterThan(removedBeforeOrgSwitch);
    expect(await loadHrSelfPayslipsList(deps)).toEqual({ ok: false, reason: 'biometric-locked' });
    expect(spies.list).toHaveBeenCalledTimes(1);
  });

  it('verifies HomeScreen, HrWorkspaceScreen, and HrPayslipsView wire deep-link routing through orgSlug guard and createPayslipGate without auto-unlock', () => {
    const screensSrc = readFileSync(join(MOBILE_ROOT, 'src', 'ui', 'screens.tsx'), 'utf8');
    const workspaceSrc = readFileSync(join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrWorkspaceScreen.tsx'), 'utf8');
    const payslipsSrc = readFileSync(join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrPayslipsView.tsx'), 'utf8');

    expect(screensSrc).toContain('matchesActiveHrOrg(props.initialHrRoute, orgSlug)');
    expect(workspaceSrc).toContain('resolveHrDeepLinkTarget');
    expect(workspaceSrc).toContain("if (subTab === 'payslips' && canOpenAttendance)");
    expect(workspaceSrc).toContain('<HrPayslipsView');
    expect(workspaceSrc).not.toContain('autoUnlock');
    expect(payslipsSrc).toContain('createPayslipGate');
    expect(payslipsSrc).toContain('enabled: gateUnlocked');
    expect(payslipsSrc).toContain('isGateUnlockedForScope');
  });

  it('resolves all 5 hr.* push kinds safely and rejects active orgSlug mismatches, viewer/unlinked capabilities, and malformed URLs or UUIDs', () => {
    const cases: ReadonlyArray<{
      kind: string;
      payloadWithPath: Record<string, unknown>;
      payloadKindOnly: Record<string, unknown>;
      expectedRoute: HrDeepLinkRoute;
      expectedTargetForStaff: ReturnType<typeof resolveHrDeepLinkTarget>;
      expectedTargetForManager: ReturnType<typeof resolveHrDeepLinkTarget>;
    }> = [
      {
        kind: 'hr.approval_waiting',
        payloadWithPath: {
          kind: 'hr.approval_waiting',
          orgSlug: 'acme-co',
          subjectId: null,
          path: '/acme-co/hr/attendance?tab=approvals',
        },
        payloadKindOnly: { kind: 'hr.approval_waiting', orgSlug: 'acme-co' },
        expectedRoute: { kind: 'hr', orgSlug: 'acme-co', tab: 'team' },
        expectedTargetForStaff: { tab: 'attendance', attendanceSection: 'checkin', timesheetPeriodId: null },
        expectedTargetForManager: { tab: 'team', attendanceSection: null, timesheetPeriodId: null },
      },
      {
        kind: 'hr.attendance_reminder',
        payloadWithPath: {
          kind: 'hr.attendance_reminder',
          orgSlug: 'acme-co',
          subjectId: null,
          path: '/acme-co/hr/my?tab=checkin',
        },
        payloadKindOnly: { kind: 'hr.attendance_reminder', orgSlug: 'acme-co' },
        expectedRoute: { kind: 'hr', orgSlug: 'acme-co', tab: 'attendance', attendanceSection: 'checkin' },
        expectedTargetForStaff: { tab: 'attendance', attendanceSection: 'checkin', timesheetPeriodId: null },
        expectedTargetForManager: { tab: 'attendance', attendanceSection: 'checkin', timesheetPeriodId: null },
      },
      {
        kind: 'hr.timesheet_published',
        payloadWithPath: {
          kind: 'hr.timesheet_published',
          orgSlug: 'acme-co',
          subjectId: PERIOD_ID,
          path: `/acme-co/hr/my?tab=timesheet&timesheetPeriodId=${PERIOD_ID}`,
        },
        payloadKindOnly: { kind: 'hr.timesheet_published', orgSlug: 'acme-co', subjectId: PERIOD_ID },
        expectedRoute: {
          kind: 'hr',
          orgSlug: 'acme-co',
          tab: 'attendance',
          attendanceSection: 'timesheet',
          timesheetPeriodId: PERIOD_ID,
        },
        expectedTargetForStaff: {
          tab: 'attendance',
          attendanceSection: 'timesheet',
          timesheetPeriodId: PERIOD_ID,
        },
        expectedTargetForManager: {
          tab: 'attendance',
          attendanceSection: 'timesheet',
          timesheetPeriodId: PERIOD_ID,
        },
      },
      {
        kind: 'hr.shift_published',
        payloadWithPath: {
          kind: 'hr.shift_published',
          orgSlug: 'acme-co',
          subjectId: null,
          path: '/acme-co/hr/my?tab=shifts',
        },
        payloadKindOnly: { kind: 'hr.shift_published', orgSlug: 'acme-co' },
        expectedRoute: { kind: 'hr', orgSlug: 'acme-co', tab: 'attendance', attendanceSection: 'checkin' },
        expectedTargetForStaff: { tab: 'attendance', attendanceSection: 'checkin', timesheetPeriodId: null },
        expectedTargetForManager: { tab: 'attendance', attendanceSection: 'checkin', timesheetPeriodId: null },
      },
      {
        kind: 'hr.payslip_published',
        payloadWithPath: {
          kind: 'hr.payslip_published',
          orgSlug: 'acme-co',
          subjectId: RUN_ID,
          path: `/acme-co/hr/my?tab=payslips&runId=${RUN_ID}`,
        },
        payloadKindOnly: { kind: 'hr.payslip_published', orgSlug: 'acme-co', subjectId: RUN_ID },
        expectedRoute: { kind: 'hr', orgSlug: 'acme-co', tab: 'payslips', runId: RUN_ID },
        expectedTargetForStaff: { tab: 'payslips', attendanceSection: null, timesheetPeriodId: null },
        expectedTargetForManager: { tab: 'payslips', attendanceSection: null, timesheetPeriodId: null },
      },
    ];

    for (const c of cases) {
      const parsedPath = parseNativePushRoute(c.payloadWithPath);
      const parsedKind = parseNativePushRoute(c.payloadKindOnly);
      expect(parsedPath, `${c.kind} path`).toEqual(c.expectedRoute);
      expect(parsedKind, `${c.kind} kind fallback`).toEqual(c.expectedRoute);

      const route = parsedPath as HrDeepLinkRoute;
      expect(
        resolveHrDeepLinkTarget({
          route,
          activeOrgSlug: 'acme-co',
          canOpenAttendance: true,
          canOpenTeam: false,
        }),
        `${c.kind} staff target`,
      ).toEqual(c.expectedTargetForStaff);

      expect(
        resolveHrDeepLinkTarget({
          route,
          activeOrgSlug: 'ACME-CO',
          canOpenAttendance: true,
          canOpenTeam: true,
        }),
        `${c.kind} manager target`,
      ).toEqual(c.expectedTargetForManager);

      // Active orgSlug mismatch is strictly rejected for every hr.* kind.
      expect(
        resolveHrDeepLinkTarget({
          route,
          activeOrgSlug: 'other-org',
          canOpenAttendance: true,
          canOpenTeam: true,
        }),
        `${c.kind} org mismatch`,
      ).toBeNull();

      expect(
        resolveHrDeepLinkTarget({
          route,
          activeOrgSlug: '',
          canOpenAttendance: true,
          canOpenTeam: true,
        }),
        `${c.kind} empty org`,
      ).toBeNull();

      // Viewer / no capabilities is strictly rejected.
      expect(
        resolveHrDeepLinkTarget({
          route,
          activeOrgSlug: 'acme-co',
          canOpenAttendance: false,
          canOpenTeam: false,
        }),
        `${c.kind} viewer/no capabilities`,
      ).toBeNull();
    }

    // Cross-org path vs metadata mismatch fails closed when resolved against active orgSlug.
    const crossOrgPathRoute = parseNativePushRoute({
      kind: 'hr.payslip_published',
      orgSlug: 'acme-co',
      subjectId: RUN_ID,
      path: `/other-org/hr/my?tab=payslips&runId=${RUN_ID}`,
    });
    if (crossOrgPathRoute !== null) {
      expect(
        resolveHrDeepLinkTarget({
          route: crossOrgPathRoute as HrDeepLinkRoute,
          activeOrgSlug: 'acme-co',
          canOpenAttendance: true,
          canOpenTeam: true,
        }),
      ).toBeNull();
    }

    // Malformed URLs, external hosts, path traversal, invalid UUIDs, and tampered paths fail closed.
    const rejectedPayloads: ReadonlyArray<unknown> = [
      null,
      'not-an-object',
      { kind: 'hr.payslip_published', orgSlug: '../evil', subjectId: RUN_ID },
      { kind: 'hr.payslip_published', orgSlug: '', subjectId: RUN_ID },
      { kind: 'hr.unknown_kind', orgSlug: 'acme-co' },
      {
        kind: 'hr.payslip_published',
        orgSlug: 'acme-co',
        subjectId: RUN_ID,
        path: 'https://evil.example/acme-co/hr/my?tab=payslips',
      },
      {
        kind: 'hr.payslip_published',
        orgSlug: 'acme-co',
        subjectId: RUN_ID,
        path: '//evil.example/acme-co/hr/my?tab=payslips',
      },
      { path: '/acme-co/hr/my?tab=payslips&runId=not-a-uuid' },
      { path: `/acme-co/hr/my?tab=payslips&runId=${RUN_ID}&runId=bad` },
      { path: '/acme-co/hr/my?tab=timesheet&timesheetPeriodId=12345' },
      { path: '/acme-co/../other/hr/my?tab=payslips' },
      { path: '/acme-co/%2e%2e/other/hr/my?tab=payslips' },
      { path: '/acme-co\\other/hr/my?tab=payslips' },
      { path: '/acme-co/hr/my?tab=payslips\r\n' },
      { path: '/acme-co/hr/settings' },
      { path: '/acme-co/hr/my?tab=admin' },
    ];
    for (const payload of rejectedPayloads) {
      expect(parseNativePushRoute(payload), JSON.stringify(payload)).toBeNull();
    }
  });
});
