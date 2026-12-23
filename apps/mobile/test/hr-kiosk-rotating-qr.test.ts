// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { LudyClient } from '@ludy/client';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import {
  createMockQrScannerPort,
  createQrScannerPort,
  extractAttendanceQrToken,
  isRotatingQrToken,
} from '../src/platform/qr-scanner.ts';
import { parseNativePushRoute } from '../src/push/deep-link.ts';
import { submitHrCheckIn, submitHrCheckOut } from '../src/screens/hr/attendance-actions.ts';
import { resolveHrDeepLinkTarget } from '../src/screens/hr/attendance-ext-model.ts';
import { HR_KIOSK_MESSAGES } from '../src/screens/hr/i18n-kiosk.ts';
import {
  loadHrKioskOfflinePunches,
  loadHrSelfKioskPinStatus,
  submitHrKioskOfflinePunchDecide,
  submitHrSelfKioskPinSet,
} from '../src/screens/hr/kiosk-actions.ts';
import {
  buildOfflinePunchDecideInput,
  buildOfflinePunchListInput,
  buildSelfKioskPinSetInput,
  classifyKioskPinError,
  classifyOfflinePunchError,
  countHighClockSkewPunches,
  didOfflineQueueShrinkBetweenPages,
  extractOfflinePunchBranches,
  filterOfflinePunches,
  flattenOfflinePunchPages,
  formatClockSkew,
  HR_KIOSK_OFFLINE_OFFSET_MAX,
  hrKioskOfflinePunchQueryKey,
  hrSelfKioskPinStatusQueryKey,
  kioskPinFailureMessageKey,
  maskKioskEmployeeCode,
  mergeOfflinePunchBranches,
  nextOfflinePunchPageOffset,
  offlinePunchFailureMessageKey,
  resolveAttendanceQrErrorMessageKey,
  resolveOfflineQueueTotalPending,
  shouldEscalateKioskPinScopeFailure,
  shouldShowOfflineQueueListErrorBanner,
  toggleCheckOutQrPanelState,
  type HrKioskOfflinePunchItem,
  type HrKioskOfflinePunchListResult,
} from '../src/screens/hr/kiosk-model.ts';
import {
  buildCheckInInput,
  buildCheckOutInput,
  classifyHrActionError,
} from '../src/screens/hr/model.ts';
import { resolveActionFeedNavigation } from '../src/screens/hr/ops-pulse-model.ts';

const SAMPLE_ROTATING_TOKEN = ['lqr1', 'loc_hcm_01', '58420123', 'a'.repeat(32)].join('.');
const PUNCH_ID_1 = '01950000-0000-7000-8000-000000000101';
const PUNCH_ID_2 = '01950000-0000-7000-8000-000000000102';
const LOC_ID_1 = '01950000-0000-7000-8000-000000000201';
const LOC_ID_2 = '01950000-0000-7000-8000-000000000202';
const EMP_ID_1 = '01950000-0000-7000-8000-000000000301';
const EMP_ID_2 = '01950000-0000-7000-8000-000000000302';
const ENTITY_ID = '01950000-0000-7000-8000-000000000401';
const DEVICE_ID = '01950000-0000-7000-8000-000000000501';

interface ContractSchema {
  safeParse(value: unknown): { success: boolean };
  parse(value: unknown): unknown;
}

interface HrKioskContractExports {
  zHrKioskOfflinePunchDecide: ContractSchema;
  zHrKioskOfflinePunchList: ContractSchema;
  zHrKioskPinSetResult: ContractSchema;
  zHrSelfKioskPinSet: ContractSchema;
  zHrSelfKioskPinStatusResult: ContractSchema;
}

interface PackageManifest {
  exports?: Record<string, string | { default?: string; import?: string }>;
  main?: string;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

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

async function loadKioskContract(): Promise<HrKioskContractExports> {
  const url = resolvePackageEntry('packages/kernel-contract');
  return (await import(/* @vite-ignore */ url)) as HrKioskContractExports;
}

function makeOfflinePunch(
  overrides: Partial<HrKioskOfflinePunchItem> = {},
): HrKioskOfflinePunchItem {
  return {
    id: PUNCH_ID_1,
    legalEntityId: ENTITY_ID,
    kioskDeviceId: DEVICE_ID,
    deviceName: 'Kiosk Quầy 1',
    workLocationId: LOC_ID_1,
    workLocationCode: 'HCM-01',
    workLocationName: 'Chi nhánh Quận 1',
    employeeId: EMP_ID_1,
    employeeName: 'Nguyễn Minh An',
    kioskCode: 'NV0042',
    clientPunchId: '01950000-0000-7000-8000-000000000601',
    punchKind: 'check_in',
    workDate: '2026-12-19',
    deviceRecordedAt: '2026-12-19T01:02:00Z',
    serverReceivedAt: '2026-12-19T01:02:20Z',
    clockSkewSeconds: 20,
    highClockSkew: false,
    pinVerified: true,
    reviewStatus: 'pending',
    reviewedBy: null,
    reviewedAt: null,
    reviewNote: null,
    attendanceLogId: null,
    ...overrides,
  };
}

describe('QrScannerPort and attendance QR payload extraction (#10097)', () => {
  it('extracts rotating lqr1 tokens from raw payloads, #qr fragments, and ?qr query params', () => {
    expect(isRotatingQrToken(SAMPLE_ROTATING_TOKEN)).toBe(true);
    expect(isRotatingQrToken('STATIC-BRANCH-CODE')).toBe(false);

    expect(extractAttendanceQrToken(SAMPLE_ROTATING_TOKEN)).toEqual({
      ok: true,
      token: SAMPLE_ROTATING_TOKEN,
      mode: 'rotating',
    });

    expect(
      extractAttendanceQrToken(`https://app.ludy.vn/o/acme/hr/my#qr=${SAMPLE_ROTATING_TOKEN}`),
    ).toEqual({
      ok: true,
      token: SAMPLE_ROTATING_TOKEN,
      mode: 'rotating',
    });

    expect(extractAttendanceQrToken(`#qr=${SAMPLE_ROTATING_TOKEN}`)).toEqual({
      ok: true,
      token: SAMPLE_ROTATING_TOKEN,
      mode: 'rotating',
    });

    expect(
      extractAttendanceQrToken(`https://app.ludy.vn/o/acme/hr/my?qrToken=${SAMPLE_ROTATING_TOKEN}`),
    ).toEqual({
      ok: true,
      token: SAMPLE_ROTATING_TOKEN,
      mode: 'rotating',
    });

    expect(extractAttendanceQrToken(`/hr/attendance?qrToken=${SAMPLE_ROTATING_TOKEN}`)).toEqual({
      ok: true,
      token: SAMPLE_ROTATING_TOKEN,
      mode: 'rotating',
    });

    expect(extractAttendanceQrToken('  BRANCH-HCM-01-STATIC  ')).toEqual({
      ok: true,
      token: 'BRANCH-HCM-01-STATIC',
      mode: 'static',
    });
  });

  it('rejects empty, malformed, oversized, control-char, and non-QR URL payloads', () => {
    expect(extractAttendanceQrToken('')).toEqual({ ok: false, reason: 'empty' });
    expect(extractAttendanceQrToken('   ')).toEqual({ ok: false, reason: 'empty' });
    expect(extractAttendanceQrToken('lqr1.only-two')).toEqual({
      ok: false,
      reason: 'invalid-format',
    });
    expect(extractAttendanceQrToken('https://app.ludy.vn/o/acme/hr/my')).toEqual({
      ok: false,
      reason: 'invalid-format',
    });
    expect(extractAttendanceQrToken('bad\ntoken')).toEqual({
      ok: false,
      reason: 'invalid-format',
    });
    expect(extractAttendanceQrToken('a'.repeat(513))).toEqual({
      ok: false,
      reason: 'too-long',
    });
  });

  it('handles native bridge success, permission-denied, cancelled, unavailable, and errors', async () => {
    const okPort = createQrScannerPort({
      loadModule: async () => ({
        isAvailableAsync: async () => true,
        requestCameraPermissionsAsync: async () => ({ granted: true }),
        scanQrCodeAsync: async () => ({ status: 'ok', rawValue: `#qr=${SAMPLE_ROTATING_TOKEN}` }),
      }),
    });
    expect(await okPort.isAvailable()).toBe(true);
    expect(await okPort.scanQrOnce()).toEqual({
      status: 'ok',
      rawValue: `#qr=${SAMPLE_ROTATING_TOKEN}`,
    });

    const deniedPort = createQrScannerPort({
      loadModule: async () => ({
        requestCameraPermissionsAsync: async () => ({ status: 'denied', granted: false }),
        scanQrCodeAsync: async () => ({ rawValue: SAMPLE_ROTATING_TOKEN }),
      }),
    });
    expect(await deniedPort.scanQrOnce()).toEqual({ status: 'permission-denied' });

    const cancelledPort = createQrScannerPort({
      loadModule: async () => ({
        requestCameraPermissionsAsync: async () => ({ granted: true }),
        scanQrCodeAsync: async () => ({ cancelled: true }),
      }),
    });
    expect(await cancelledPort.scanQrOnce()).toEqual({ status: 'cancelled' });

    const unavailablePort = createQrScannerPort({
      loadModule: async () => null,
    });
    expect(await unavailablePort.isAvailable()).toBe(false);
    expect(await unavailablePort.scanQrOnce()).toEqual({ status: 'unavailable' });

    const mockPort = createMockQrScannerPort(() => ({
      status: 'ok',
      rawValue: SAMPLE_ROTATING_TOKEN,
    }));
    expect(await mockPort.isAvailable()).toBe(true);
    expect(await mockPort.scanQrOnce()).toEqual({
      status: 'ok',
      rawValue: SAMPLE_ROTATING_TOKEN,
    });
  });
});

describe('Rotating QR check-in/out builders and Vietnamese recovery copy (#10097)', () => {
  it('builds rotating QR check-in and check-out payloads while preserving legacy check-out', async () => {
    const checkInBuilt = buildCheckInInput({
      method: 'qr',
      qrToken: SAMPLE_ROTATING_TOKEN,
    });
    expect(checkInBuilt).toEqual({
      ok: true,
      payload: {
        method: 'qr',
        qrToken: SAMPLE_ROTATING_TOKEN,
      },
    });

    expect(
      buildCheckOutInput({
        workDate: '2026-12-19',
        qrToken: SAMPLE_ROTATING_TOKEN,
      }),
    ).toEqual({
      workDate: '2026-12-19',
      qrToken: SAMPLE_ROTATING_TOKEN,
    });

    // Legacy 1-tap check-out without QR remains untouched.
    expect(buildCheckOutInput({ workDate: '2026-12-19' })).toEqual({
      workDate: '2026-12-19',
    });

    const checkInSpy = vi.fn(async () => ({ id: PUNCH_ID_1 }));
    const checkOutSpy = vi.fn(async () => ({ id: PUNCH_ID_1 }));
    const client = {
      hr: {
        self: {
          attendance: {
            checkIn: checkInSpy,
            checkOut: checkOutSpy,
          },
        },
      },
    } as unknown as LudyClient;

    const inRes = await submitHrCheckIn(
      { client },
      { method: 'qr', qrToken: SAMPLE_ROTATING_TOKEN },
    );
    expect(inRes.ok).toBe(true);
    expect(checkInSpy).toHaveBeenCalledWith({
      method: 'qr',
      qrToken: SAMPLE_ROTATING_TOKEN,
    });

    const outRes = await submitHrCheckOut(
      { client },
      { workDate: '2026-12-19', qrToken: SAMPLE_ROTATING_TOKEN },
    );
    expect(outRes.ok).toBe(true);
    expect(checkOutSpy).toHaveBeenCalledWith({
      workDate: '2026-12-19',
      qrToken: SAMPLE_ROTATING_TOKEN,
    });
  });

  it('distinguishes expired rotating QR, wrong-branch checkout QR, and legacy static QR errors', () => {
    const tVi = createTranslator('vi');

    const expiredKey = resolveAttendanceQrErrorMessageKey(
      { reason: 'qr-invalid', message: 'Mã QR điểm danh không hợp lệ hoặc đã hết hạn' },
      SAMPLE_ROTATING_TOKEN,
      'checkin',
    );
    expect(expiredKey).toBe('hr.kiosk.qr.error.expiredRotating');
    expect(tVi(expiredKey)).toBe('Mã QR đã hết hạn, vui lòng quét lại trên màn hình quầy');

    const wrongBranchKey = resolveAttendanceQrErrorMessageKey(
      { reason: 'qr-invalid', message: 'Mã QR check-out không khớp với chi nhánh đã check-in' },
      SAMPLE_ROTATING_TOKEN,
      'checkout',
    );
    expect(wrongBranchKey).toBe('hr.kiosk.qr.error.wrongBranchCheckOut');

    const staticKey = resolveAttendanceQrErrorMessageKey(
      { reason: 'qr-invalid', message: 'Mã QR điểm danh không hợp lệ hoặc đã thay đổi' },
      'STATIC-OLD-CODE',
      'checkin',
    );
    expect(staticKey).toBe('hr.attendance.error.qrInvalid');
  });
});

describe('Employee self Kiosk PIN model, actions, and contract parity (#10097)', () => {
  it('validates 4-6 digit PINs and matches kernel contract schema without leaking PIN in errors', async () => {
    const contract = await loadKioskContract();

    const ok4 = buildSelfKioskPinSetInput({ pin: '1234', confirmPin: '1234' });
    expect(ok4).toEqual({ ok: true, payload: { pin: '1234' } });
    if (ok4.ok) {
      expect(contract.zHrSelfKioskPinSet.safeParse(ok4.payload).success).toBe(true);
    }

    const ok6WithCode = buildSelfKioskPinSetInput({
      pin: '098765',
      confirmPin: '098765',
      kioskCode: 'nv-01',
    });
    expect(ok6WithCode).toEqual({
      ok: true,
      payload: { pin: '098765', kioskCode: 'NV-01' },
    });
    if (ok6WithCode.ok) {
      expect(contract.zHrSelfKioskPinSet.safeParse(ok6WithCode.payload).success).toBe(true);
    }

    const shortErr = buildSelfKioskPinSetInput({ pin: '123', confirmPin: '123' });
    expect(shortErr).toEqual({ ok: false, reason: 'invalid-pin' });
    expect(JSON.stringify(shortErr)).not.toContain('123');

    const alphaErr = buildSelfKioskPinSetInput({ pin: '12ab', confirmPin: '12ab' });
    expect(alphaErr).toEqual({ ok: false, reason: 'invalid-pin' });

    const mismatchErr = buildSelfKioskPinSetInput({ pin: '4567', confirmPin: '4568' });
    expect(mismatchErr).toEqual({ ok: false, reason: 'pin-mismatch' });
    expect(JSON.stringify(mismatchErr)).not.toContain('4567');

    const badCode = buildSelfKioskPinSetInput({
      pin: '4567',
      confirmPin: '4567',
      kioskCode: 'a',
    });
    expect(badCode).toEqual({ ok: false, reason: 'code-invalid' });
  });

  it('classifies kiosk PIN domain errors and executes self PIN status/set actions', async () => {
    expect(classifyKioskPinError({ code: 'HR_KIOSK_CODE_TAKEN', status: 409 }).reason).toBe(
      'code-taken',
    );
    expect(kioskPinFailureMessageKey('code-taken')).toBe('hr.kiosk.pin.error.codeTaken');
    expect(classifyKioskPinError({ code: 'HR_KIOSK_CODE_INVALID', status: 422 }).reason).toBe(
      'code-invalid',
    );
    expect(classifyKioskPinError({ code: 'HR_KIOSK_PIN_SAVE_FAILED', status: 500 }).reason).toBe(
      'pin-save-failed',
    );
    expect(classifyKioskPinError({ code: 'HR_EMPLOYEE_ENDED', status: 409 }).reason).toBe(
      'employee-ended',
    );

    const contract = await loadKioskContract();

    const statusFixture = {
      employeeId: EMP_ID_1,
      legalEntityId: ENTITY_ID,
      kioskEnabled: true,
      hasPin: true,
      kioskCode: 'NV0042',
      isLocked: false,
      lockedUntil: null,
      updatedAt: '2026-12-19T08:00:00Z',
    };
    expect(contract.zHrSelfKioskPinStatusResult.safeParse(statusFixture).success).toBe(true);
    const setFixture = {
      employeeId: EMP_ID_1,
      legalEntityId: ENTITY_ID,
      kioskCode: 'NV0042',
      updatedAt: '2026-12-19T09:00:00Z',
    };
    expect(contract.zHrKioskPinSetResult.safeParse(setFixture).success).toBe(true);

    const client = {
      hr: {
        self: {
          kiosk: {
            pin: {
              status: vi.fn(async () => statusFixture),
              set: vi.fn(async () => setFixture),
            },
          },
        },
      },
    } as unknown as LudyClient;

    expect(await loadHrSelfKioskPinStatus({ client, isOffline: true })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(await loadHrSelfKioskPinStatus({ client })).toEqual({
      ok: true,
      value: statusFixture,
    });
    expect(
      await submitHrSelfKioskPinSet({ client }, { pin: '2468', confirmPin: '2468' }),
    ).toEqual({
      ok: true,
      value: setFixture,
    });

    expect(hrSelfKioskPinStatusQueryKey('https://a.test', 'acme', 'u1')).toEqual([
      'hr',
      'self-kiosk-pin-status',
      'https://a.test',
      'acme',
      'u1',
    ]);
  });
});

describe('Manager offline kiosk punch queue model, actions, and error handling (#10097)', () => {
  it('builds list/decide payloads matching kernel contract schemas and filters branches/anomalies', async () => {
    const contract = await loadKioskContract();
    const listInput = buildOfflinePunchListInput({ workLocationId: LOC_ID_1, limit: 500 });
    expect(listInput).toEqual({
      reviewStatus: 'pending',
      workLocationId: LOC_ID_1,
      limit: 200,
      offset: 0,
    });
    expect(contract.zHrKioskOfflinePunchList.safeParse(listInput).success).toBe(true);

    const decideBuilt = buildOfflinePunchDecideInput({
      ids: [PUNCH_ID_1, PUNCH_ID_1, PUNCH_ID_2],
      decision: 'approve',
      note: '  Đã đối chiếu lịch ca  ',
    });
    expect(decideBuilt).toEqual({
      ok: true,
      payload: {
        ids: [PUNCH_ID_1, PUNCH_ID_2],
        decision: 'approve',
        note: 'Đã đối chiếu lịch ca',
      },
    });
    if (decideBuilt.ok) {
      expect(contract.zHrKioskOfflinePunchDecide.safeParse(decideBuilt.payload).success).toBe(true);
    }

    expect(buildOfflinePunchDecideInput({ ids: [], decision: 'approve' })).toEqual({
      ok: false,
      reason: 'no-selection',
    });
    expect(
      buildOfflinePunchDecideInput({
        ids: Array.from({ length: 101 }, (_, i) => `id-${i}`),
        decision: 'approve',
      }),
    ).toEqual({
      ok: false,
      reason: 'too-many-selected',
    });
    expect(
      buildOfflinePunchDecideInput({
        ids: [PUNCH_ID_1],
        decision: 'reject',
        note: 'x'.repeat(501),
      }),
    ).toEqual({
      ok: false,
      reason: 'note-too-long',
    });

    const items = [
      makeOfflinePunch({ id: PUNCH_ID_1, workLocationId: LOC_ID_1, workLocationName: 'Chi nhánh Q1' }),
      makeOfflinePunch({
        id: PUNCH_ID_2,
        workLocationId: LOC_ID_2,
        workLocationCode: 'HCM-02',
        workLocationName: 'Chi nhánh Q7',
        employeeId: EMP_ID_2,
        kioskCode: 'NV0099',
        clockSkewSeconds: 420,
        highClockSkew: true,
        pinVerified: false,
      }),
      makeOfflinePunch({
        id: '01950000-0000-7000-8000-000000000103',
        workLocationId: null,
        workLocationCode: null,
        workLocationName: null,
        employeeId: EMP_ID_1,
        kioskCode: 'NV0042',
        clockSkewSeconds: 5,
        highClockSkew: false,
        pinVerified: true,
      }),
    ];

    // Entity-wide kiosk punches (workLocationId: null) do not crash branch extraction.
    expect(extractOfflinePunchBranches(items)).toHaveLength(2);
    expect(countHighClockSkewPunches(items)).toBe(1);
    expect(filterOfflinePunches(items, { workLocationId: LOC_ID_2 })).toHaveLength(1);
    expect(filterOfflinePunches(items, { highSkewOnly: true }).map((i) => i.id)).toEqual([
      PUNCH_ID_2,
    ]);
    expect(maskKioskEmployeeCode('NV0042', EMP_ID_1)).toBe('***042');
    expect(maskKioskEmployeeCode(null, EMP_ID_1)).toBe('***0301');
    expect(formatClockSkew(45, 'vi')).toBe('+45 giây');
    expect(formatClockSkew(420, 'vi')).toBe('+7 phút');
    expect(formatClockSkew(-125, 'en')).toBe('-2m 5s');
    expect(hrKioskOfflinePunchQueryKey('https://a.test', 'acme', 'u1')).toEqual([
      'hr',
      'kiosk-offline-punches',
      'https://a.test',
      'acme',
      'u1',
      '',
    ]);
  });

  it('maps frozen timesheet, locked payroll, self-approval, and forbidden errors clearly', async () => {
    const tVi = createTranslator('vi');

    const cases: Array<{ err: unknown; expectedReason: string; contains: string }> = [
      {
        err: { code: 'HR_KIOSK_TIMESHEET_LOCKED', status: 409 },
        expectedReason: 'timesheet-locked',
        contains: 'Bảng công',
      },
      {
        err: { code: 'HR_KIOSK_PAYROLL_LOCKED', status: 409 },
        expectedReason: 'payroll-locked',
        contains: 'Kỳ lương',
      },
      {
        err: { code: 'HR_LEAVE_REQUEST_SELF_APPROVAL', status: 403 },
        expectedReason: 'self-approval',
        contains: 'tự duyệt',
      },
      {
        err: { code: 'HR_KIOSK_OFFLINE_PUNCH_NOT_FOUND', status: 404 },
        expectedReason: 'offline-punch-not-found',
        contains: 'Không tìm thấy',
      },
      {
        err: { code: 'FORBIDDEN', status: 403, message: 'branch scope' },
        expectedReason: 'forbidden',
        contains: 'chi nhánh',
      },
    ];

    for (const c of cases) {
      const classified = classifyOfflinePunchError(c.err);
      expect(classified.reason).toBe(c.expectedReason);
      expect(tVi(offlinePunchFailureMessageKey(classified.reason))).toContain(c.contains);
    }

    const onKernelError = vi.fn();
    const listSpy = vi.fn(async () => ({
      legalEntityId: ENTITY_ID,
      items: [makeOfflinePunch()],
      pendingCount: 1,
      hasMore: false,
    }));
    const decideSpy = vi.fn(async () => ({
      decision: 'approve' as const,
      processedCount: 1,
      skippedAlreadyDecidedCount: 0,
      items: [
        {
          id: PUNCH_ID_1,
          reviewStatus: 'approved' as const,
          attendanceLogId: PUNCH_ID_2,
          alreadyDecided: false,
        },
      ],
    }));
    const client = {
      hr: {
        kiosk: {
          offlinePunch: {
            list: listSpy,
            decide: decideSpy,
          },
        },
      },
    } as unknown as LudyClient;

    const loaded = await loadHrKioskOfflinePunches({ client, onKernelError });
    expect(loaded.ok).toBe(true);

    const decided = await submitHrKioskOfflinePunchDecide(
      { client, onKernelError },
      { ids: [PUNCH_ID_1], decision: 'approve', note: 'OK' },
    );
    expect(decided.ok).toBe(true);
    expect(decideSpy).toHaveBeenCalledWith({
      ids: [PUNCH_ID_1],
      decision: 'approve',
      note: 'OK',
    });
  });
});

describe('Vy Ops Pulse routing and HR kiosk deep links (#10097)', () => {
  it('routes kiosk-offline-pending and kiosk-anomaly-review cleanly in-app', () => {
    expect(
      resolveActionFeedNavigation(
        {
          id: 'kiosk-offline-pending',
          category: 'kiosk_offline_pending',
          href: '/hr/attendance',
        },
        { canOpenTeam: true },
      ),
    ).toEqual({
      kind: 'in-app-section',
      section: 'kiosk-offline',
      buttonLabelKey: 'hr.kiosk.ops.openOfflineQueue',
    });

    expect(
      resolveActionFeedNavigation(
        {
          id: 'kiosk-anomaly-review',
          category: 'kiosk_anomaly_review',
          href: '/hr/attendance',
        },
        { canOpenTeam: false },
      ),
    ).toEqual({
      kind: 'in-app-section',
      section: 'kiosk-offline',
      filterHighSkew: true,
      buttonLabelKey: 'hr.kiosk.ops.reviewAnomalies',
    });
  });

  it('parses and resolves kiosk offline and kiosk PIN deep links safely', () => {
    const offlineRoute = parseNativePushRoute({
      path: '/o/acme-co/hr/attendance?tab=kiosk_offline',
    });
    expect(offlineRoute).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'team',
      focusKioskOffline: true,
    });

    const anomalyPush = parseNativePushRoute({
      kind: 'hr.kiosk_anomaly_review',
      orgSlug: 'acme-co',
    });
    expect(anomalyPush).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'team',
      focusKioskOffline: true,
      focusKioskHighSkew: true,
    });

    const anomalyPath = parseNativePushRoute({
      path: '/o/acme-co/hr/attendance?tab=kiosk_anomalies',
    });
    expect(anomalyPath).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'team',
      focusKioskOffline: true,
      focusKioskHighSkew: true,
    });

    if (anomalyPath && anomalyPath.kind === 'hr') {
      expect(
        resolveHrDeepLinkTarget({
          route: anomalyPath,
          activeOrgSlug: 'acme-co',
          canOpenAttendance: true,
          canOpenTeam: true,
        }),
      ).toEqual({
        tab: 'team',
        attendanceSection: null,
        timesheetPeriodId: null,
        focusKioskOffline: true,
        focusKioskHighSkew: true,
      });
    }

    if (offlineRoute && offlineRoute.kind === 'hr') {
      expect(
        resolveHrDeepLinkTarget({
          route: offlineRoute,
          activeOrgSlug: 'acme-co',
          canOpenAttendance: true,
          canOpenTeam: true,
        }),
      ).toEqual({
        tab: 'team',
        attendanceSection: null,
        timesheetPeriodId: null,
        focusKioskOffline: true,
      });
    }

    const pinRoute = parseNativePushRoute({
      path: '/acme-co/hr/my?tab=kiosk_pin',
    });
    expect(pinRoute).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'attendance',
      attendanceSection: 'checkin',
      focusKioskPin: true,
    });

    if (pinRoute && pinRoute.kind === 'hr') {
      expect(
        resolveHrDeepLinkTarget({
          route: pinRoute,
          activeOrgSlug: 'acme-co',
          canOpenAttendance: true,
          canOpenTeam: false,
        }),
      ).toEqual({
        tab: 'attendance',
        attendanceSection: 'checkin',
        timesheetPeriodId: null,
        focusKioskPin: true,
      });
    }
  });
});

describe('Stage 38B-4 static hygiene, i18n parity, privacy, and #1210 compliance', () => {
  const ROOT = join(import.meta.dirname, '..');
  const NEW_FILES = [
    'src/platform/qr-scanner.ts',
    'src/screens/hr/i18n-kiosk.ts',
    'src/screens/hr/kiosk-model.ts',
    'src/screens/hr/kiosk-actions.ts',
    'src/screens/hr/HrKioskOfflineQueueSection.tsx',
    'src/screens/hr/HrSelfKioskPinCard.tsx',
  ];

  it('enforces SPDX headers, zero em/en dashes, zero banned imports, zero storage/logging, and #1210 rules', () => {
    for (const rel of NEW_FILES) {
      const content = readFileSync(join(ROOT, rel), 'utf8');
      expect(content.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), rel).toBe(true);
      expect(content, `${rel} must not contain em/en dashes`).not.toMatch(/[\u2014\u2013]/);
      expect(content, `${rel} must not import @ludy/kernel-contract or @ludy/l10n-vn`).not.toMatch(
        /@ludy\/(kernel-contract|l10n-vn)/,
      );
      expect(content, `${rel} must not call console.*`).not.toMatch(
        /\bconsole\.(log|info|debug|warn|error|trace)\b/,
      );
      expect(content, `${rel} must not use persistent storage or biometric APIs`).not.toMatch(
        /AsyncStorage|SecureStore|localStorage|sessionStorage|expo-sqlite|MMKV|local-auth|LocalAuthentication/,
      );
      expect(content, `${rel} must comply with #1210 coworker rules`).not.toMatch(
        /Hỏi Ly|Ask Ly|trợ lý Ly|assistant Ly|chatbot/i,
      );
    }
  });

  it('keeps offline kiosk approval files strictly salary-free and wipes PIN buffers in memory', () => {
    for (const rel of [
      'src/screens/hr/kiosk-model.ts',
      'src/screens/hr/kiosk-actions.ts',
      'src/screens/hr/HrKioskOfflineQueueSection.tsx',
      'src/screens/hr/HrTeamConsoleView.tsx',
    ]) {
      const content = readFileSync(join(ROOT, rel), 'utf8');
      expect(content, `${rel} must remain strictly salary-free`).not.toMatch(
        /loadHrOwnerBranchLaborCost|extractOwnerBranchLaborCost|formatBranchLaborVnd|estimatedTotalLaborCostVnd|\blaborCost\b/,
      );
    }

    const pinCardSrc = readFileSync(join(ROOT, 'src/screens/hr/HrSelfKioskPinCard.tsx'), 'utf8');
    expect(pinCardSrc).toContain('secureTextEntry');
    expect(pinCardSrc).toContain('wipePinBuffers');
    expect(pinCardSrc).toContain("setPinInput('')");
    expect(pinCardSrc).toContain("setConfirmPinInput('')");
    expect(pinCardSrc).toContain('AppState.addEventListener');
    expect(pinCardSrc).toContain('session.stepUpMfa()');
    expect(pinCardSrc).toContain('shouldEscalateKioskPinScopeFailure');
    expect(pinCardSrc).not.toMatch(/onScopeRevoked\?\.\(\s*'forbidden'/);

    // A forbidden or not-linked kiosk PIN response must hide the card locally without blocking HR workspace.
    expect(shouldEscalateKioskPinScopeFailure('forbidden')).toBe(false);
    expect(shouldEscalateKioskPinScopeFailure('not-linked')).toBe(false);
    expect(shouldEscalateKioskPinScopeFailure('kernel-step-up')).toBe(false);
    expect(shouldEscalateKioskPinScopeFailure('auth')).toBe(true);
    expect(shouldEscalateKioskPinScopeFailure('module-disabled')).toBe(true);

    const offlineQueueSrc = readFileSync(
      join(ROOT, 'src/screens/hr/HrKioskOfflineQueueSection.tsx'),
      'utf8',
    );
    expect(offlineQueueSrc).toContain('session.stepUpMfa()');
    expect(offlineQueueSrc).not.toContain('styles.label');
    expect(pinCardSrc).not.toContain('styles.label');

    // Ensure HrAttendanceView never triggers qrScannerPort inside any useEffect.
    const attendanceSrc = readFileSync(join(ROOT, 'src/screens/hr/HrAttendanceView.tsx'), 'utf8');
    const effectBlocks = attendanceSrc.match(/useEffect\(\s*\(\)\s*=>\s*\{[\s\S]*?\},\s*\[[\s\S]*?\]\s*\);/g) ?? [];
    for (const block of effectBlocks) {
      expect(block).not.toContain('qrScannerPort');
      expect(block).not.toContain('scanQrOnce');
    }
  });

  it('keeps HR_KIOSK_MESSAGES vi and en keys and placeholders in exact parity', () => {
    const viKeys = Object.keys(HR_KIOSK_MESSAGES.vi).sort();
    const enKeys = Object.keys(HR_KIOSK_MESSAGES.en).sort();
    expect(viKeys).toEqual(enKeys);

    const placeholderRe = /\{(\w+)\}/g;
    for (const key of viKeys) {
      const viVal = HR_KIOSK_MESSAGES.vi[key as keyof typeof HR_KIOSK_MESSAGES.vi];
      const enVal = HR_KIOSK_MESSAGES.en[key as keyof typeof HR_KIOSK_MESSAGES.en];
      expect(viVal.trim().length, `vi:${key}`).toBeGreaterThan(0);
      expect(enVal.trim().length, `en:${key}`).toBeGreaterThan(0);
      const viPh = Array.from(viVal.matchAll(placeholderRe), (m) => m[1]).sort();
      const enPh = Array.from(enVal.matchAll(placeholderRe), (m) => m[1]).sort();
      expect(viPh, `placeholders for ${key}`).toEqual(enPh);
    }

    // Verify every t('hr.kiosk.*') call across mobile HR screens exists in HR_KIOSK_MESSAGES.
    const kioskKeySet = new Set(viKeys);
    const keyUseRe = /['"](hr\.kiosk\.[a-zA-Z0-9._-]+)['"]/g;
    for (const rel of [
      'src/screens/hr/HrAttendanceView.tsx',
      'src/screens/hr/HrKioskOfflineQueueSection.tsx',
      'src/screens/hr/HrSelfKioskPinCard.tsx',
      'src/screens/hr/kiosk-model.ts',
    ]) {
      const content = readFileSync(join(ROOT, rel), 'utf8');
      for (const match of content.matchAll(keyUseRe)) {
        const key = match[1];
        if (!key) continue;
        expect(kioskKeySet.has(key), `missing i18n key ${key} referenced in ${rel}`).toBe(true);
      }
    }
  });
});

describe('Stage 38B-4 follow-ups: server pagination, double-tap lock, checkout QR collapse, and wrong-branch subcode (#10317)', () => {
  const ROOT = join(import.meta.dirname, '..');

  it('forwards structured HR_ATTENDANCE_QR_WRONG_BRANCH subcode through submitHrCheckOut without relying on message text', async () => {
    // 1) ORPCError.data.subcode (kernel wire format preserving code: HR_ATTENDANCE_QR_INVALID)
    const classifiedOrpc = classifyHrActionError({
      code: 'HR_ATTENDANCE_QR_INVALID',
      status: 400,
      message: 'Generic non-matching error text',
      data: { subcode: 'HR_ATTENDANCE_QR_WRONG_BRANCH' },
    });
    expect(classifiedOrpc.reason).toBe('qr-invalid');
    expect(classifiedOrpc.code).toBe('HR_ATTENDANCE_QR_INVALID');
    expect(classifiedOrpc.subcode).toBe('HR_ATTENDANCE_QR_WRONG_BRANCH');
    expect(
      resolveAttendanceQrErrorMessageKey(classifiedOrpc, SAMPLE_ROTATING_TOKEN, 'checkout'),
    ).toBe('hr.kiosk.qr.error.wrongBranchCheckOut');

    // 2) DomainError.details.subcode fallback shape
    const classifiedDetails = classifyHrActionError({
      code: 'HR_ATTENDANCE_QR_INVALID',
      status: 400,
      message: 'Unrelated message',
      details: { subcode: 'HR_ATTENDANCE_QR_WRONG_BRANCH' },
    });
    expect(classifiedDetails.subcode).toBe('HR_ATTENDANCE_QR_WRONG_BRANCH');
    expect(
      resolveAttendanceQrErrorMessageKey(classifiedDetails, 'STATIC-CODE', 'checkout'),
    ).toBe('hr.kiosk.qr.error.wrongBranchCheckOut');

    // 3) Direct dedicated code HR_ATTENDANCE_QR_WRONG_BRANCH
    const classifiedDirect = classifyHrActionError({
      code: 'HR_ATTENDANCE_QR_WRONG_BRANCH',
      status: 400,
      message: 'Wrong branch',
    });
    expect(classifiedDirect.reason).toBe('qr-invalid');
    expect(
      resolveAttendanceQrErrorMessageKey(classifiedDirect, SAMPLE_ROTATING_TOKEN, 'checkout'),
    ).toBe('hr.kiosk.qr.error.wrongBranchCheckOut');

    // 4) End-to-end forwarding through submitHrCheckOut
    const checkOutFailSpy = vi.fn(async () => {
      throw {
        code: 'HR_ATTENDANCE_QR_INVALID',
        status: 400,
        message: 'Different localized copy',
        data: { subcode: 'HR_ATTENDANCE_QR_WRONG_BRANCH' },
      };
    });
    const client = {
      hr: {
        self: {
          attendance: {
            checkOut: checkOutFailSpy,
          },
        },
      },
    } as unknown as LudyClient;
    const outcome = await submitHrCheckOut(
      { client },
      { workDate: '2026-12-19', qrToken: SAMPLE_ROTATING_TOKEN },
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe('qr-invalid');
      expect(outcome.code).toBe('HR_ATTENDANCE_QR_INVALID');
      expect(outcome.subcode).toBe('HR_ATTENDANCE_QR_WRONG_BRANCH');
      expect(
        resolveAttendanceQrErrorMessageKey(outcome, SAMPLE_ROTATING_TOKEN, 'checkout'),
      ).toBe('hr.kiosk.qr.error.wrongBranchCheckOut');
    }
  });

  it('clears checkOutQrToken on panel collapse and reports clearedToken only when a token was active', () => {
    expect(toggleCheckOutQrPanelState({ open: false, token: '' })).toEqual({
      open: true,
      token: '',
      clearedToken: false,
    });

    expect(toggleCheckOutQrPanelState({ open: true, token: SAMPLE_ROTATING_TOKEN })).toEqual({
      open: false,
      token: '',
      clearedToken: true,
    });

    expect(toggleCheckOutQrPanelState({ open: true, token: '   ' })).toEqual({
      open: false,
      token: '',
      clearedToken: false,
    });
  });

  it('paginates, deduplicates, merges server branch summaries, and forwards workLocationId + offset', async () => {
    const p1 = makeOfflinePunch({ id: PUNCH_ID_1, workLocationId: LOC_ID_1 });
    const p2 = makeOfflinePunch({
      id: PUNCH_ID_2,
      workLocationId: LOC_ID_2,
      workLocationCode: 'HCM-07',
      workLocationName: 'Chi nhánh Quận 7',
    });
    const page1: HrKioskOfflinePunchListResult = {
      legalEntityId: ENTITY_ID,
      items: [p1],
      hasMore: true,
      pendingCount: 3,
      totalPendingCount: 5,
      pendingBranches: [
        { workLocationId: LOC_ID_1, workLocationCode: 'HCM-01', workLocationName: 'Chi nhánh Quận 1', pendingCount: 3 },
        { workLocationId: LOC_ID_2, workLocationCode: 'HCM-07', workLocationName: 'Chi nhánh Quận 7', pendingCount: 2 },
      ],
    };
    const page2: HrKioskOfflinePunchListResult = {
      legalEntityId: ENTITY_ID,
      items: [p1, p2],
      hasMore: false,
      pendingCount: 3,
      totalPendingCount: 5,
    };

    expect(nextOfflinePunchPageOffset(page1, 1)).toBe(1);
    expect(nextOfflinePunchPageOffset(page1, 0)).toBeUndefined();
    expect(nextOfflinePunchPageOffset(page2, 2)).toBeUndefined();
    expect(nextOfflinePunchPageOffset({ items: [], hasMore: true }, 1)).toBeUndefined();
    expect(
      nextOfflinePunchPageOffset({ items: [p1], hasMore: true }, HR_KIOSK_OFFLINE_OFFSET_MAX),
    ).toBe(HR_KIOSK_OFFLINE_OFFSET_MAX);
    expect(
      nextOfflinePunchPageOffset({ items: [p1], hasMore: true }, HR_KIOSK_OFFLINE_OFFSET_MAX + 1),
    ).toBeUndefined();

    const flattened = flattenOfflinePunchPages([page1, page2]);
    expect(flattened.map((item) => item.id)).toEqual([PUNCH_ID_1, PUNCH_ID_2]);

    const mergedBranches = mergeOfflinePunchBranches([page1], [p1], []);
    expect(mergedBranches).toEqual([
      { workLocationId: LOC_ID_1, code: 'HCM-01', name: 'Chi nhánh Quận 1', count: 3 },
      { workLocationId: LOC_ID_2, code: 'HCM-07', name: 'Chi nhánh Quận 7', count: 2 },
    ]);

    expect(resolveOfflineQueueTotalPending([page1], mergedBranches, 1)).toBe(5);
    // Older server omitting pendingBranches + totalPendingCount:
    // - While branch-filtered, preserves knownBranches and uses branchSum for "All branches" badge.
    expect(
      resolveOfflineQueueTotalPending(
        [{ legalEntityId: ENTITY_ID, items: [p1], hasMore: false, pendingCount: 1 }],
        [{ workLocationId: LOC_ID_2, code: 'HCM-07', name: 'Chi nhánh Quận 7', count: 4 }],
        1,
        { isBranchFiltered: true },
      ),
    ).toBe(4);
    // - When unfiltered and queue empties on an older server, drops stale knownBranches and returns 0.
    expect(
      mergeOfflinePunchBranches(
        [{ legalEntityId: ENTITY_ID, items: [], hasMore: false, pendingCount: 0 }],
        [],
        [{ workLocationId: LOC_ID_2, code: 'HCM-07', name: 'Chi nhánh Quận 7', count: 2 }],
        { isBranchFiltered: false },
      ),
    ).toEqual([]);
    expect(
      resolveOfflineQueueTotalPending(
        [{ legalEntityId: ENTITY_ID, items: [], hasMore: false, pendingCount: 0 }],
        [{ workLocationId: LOC_ID_2, code: 'HCM-07', name: 'Chi nhánh Quận 7', count: 2 }],
        0,
        { isBranchFiltered: false },
      ),
    ).toBe(0);

    // Fallback to cached knownBranches when an older kernel omits pendingBranches and a branch filter is active.
    expect(
      mergeOfflinePunchBranches(
        [{ legalEntityId: ENTITY_ID, items: [], hasMore: false, pendingCount: 0 }],
        [],
        [{ workLocationId: LOC_ID_2, code: 'HCM-07', name: 'Chi nhánh Quận 7', count: 2 }],
        { isBranchFiltered: true },
      ),
    ).toEqual([{ workLocationId: LOC_ID_2, code: 'HCM-07', name: 'Chi nhánh Quận 7', count: 2 }]);

    // Failed refetch with cached pages still shows the top-level error/MFA/retry banner,
    // whereas fetchNextPage errors stay localized in the pagination footer.
    expect(
      shouldShowOfflineQueueListErrorBanner({
        listErrorReason: 'kernel-step-up',
        isFetchNextPageError: false,
      }),
    ).toBe(true);
    expect(
      shouldShowOfflineQueueListErrorBanner({
        listErrorReason: 'refused',
        isFetchNextPageError: true,
      }),
    ).toBe(false);
    expect(
      shouldShowOfflineQueueListErrorBanner({
        listErrorReason: null,
        isFetchNextPageError: false,
      }),
    ).toBe(false);

    // Detects concurrent queue shrinkage between page fetches so loaded pages can be refreshed.
    expect(didOfflineQueueShrinkBetweenPages(120, 110)).toBe(true);
    expect(didOfflineQueueShrinkBetweenPages(120, 120)).toBe(false);
    expect(didOfflineQueueShrinkBetweenPages(120, 125)).toBe(false);
    expect(didOfflineQueueShrinkBetweenPages(null, 110)).toBe(false);

    // loadHrKioskOfflinePunches forwards server-side workLocationId and offset.
    const listSpy = vi.fn(async () => page1);
    const client = {
      hr: {
        kiosk: {
          offlinePunch: {
            list: listSpy,
          },
        },
      },
    } as unknown as LudyClient;
    const loaded = await loadHrKioskOfflinePunches(
      { client },
      { workLocationId: LOC_ID_2, reviewStatus: 'pending', limit: 100, offset: 100 },
    );
    expect(loaded.ok).toBe(true);
    expect(listSpy).toHaveBeenCalledWith({
      workLocationId: LOC_ID_2,
      reviewStatus: 'pending',
      limit: 100,
      offset: 100,
    });
  });

  it('wires synchronous ref lock, server-side pagination, and checkout QR collapse notice in mobile screens', () => {
    const offlineQueueSrc = readFileSync(
      join(ROOT, 'src/screens/hr/HrKioskOfflineQueueSection.tsx'),
      'utf8',
    );
    expect(offlineQueueSrc).toContain('useInfiniteQuery');
    expect(offlineQueueSrc).toContain('decisionInFlightRef');
    expect(offlineQueueSrc).toContain('decisionInFlightRef.current = true');
    expect(offlineQueueSrc).toContain('loadMoreInFlightRef');
    expect(offlineQueueSrc).toContain('workLocationId: selectedBranchId');
    expect(offlineQueueSrc).toContain('hr.kiosk.offline.loadMoreBtn');
    expect(offlineQueueSrc).toContain('hr.kiosk.offline.showingCount');
    expect(offlineQueueSrc).toContain('shouldShowOfflineQueueListErrorBanner');
    expect(offlineQueueSrc).toContain('didOfflineQueueShrinkBetweenPages');

    const attendanceSrc = readFileSync(join(ROOT, 'src/screens/hr/HrAttendanceView.tsx'), 'utf8');
    expect(attendanceSrc).toContain('toggleCheckOutQrPanelState');
    expect(attendanceSrc).toContain('hr.kiosk.qr.checkOutQrCleared');
    expect(attendanceSrc).toContain('HrActionOutcome<unknown>');
  });
});
