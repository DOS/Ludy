// SPDX-License-Identifier: AGPL-3.0-only
// Unit, PDPL LocationPort, org-switch/lock purge, and @ludy/kernel-contract sync tests for mobile HRM S33-1 (issue #9479).

import type { LudyClient } from '@ludy/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createLocationPort, deviceLocation } from '../src/platform/location.ts';
import { HR_MESSAGES_EN, HR_MESSAGES_VI } from '../src/screens/hr/i18n-hr.ts';
import {
  loadHrAttendanceList,
  loadHrSelfProfile,
  loadHrSelfShifts,
  submitHrCheckIn,
  submitHrCheckOut,
} from '../src/screens/hr/attendance-actions.ts';
import {
  addDecimalStrings,
  buildAttendanceListInput,
  buildCheckInInput,
  buildCheckOutInput,
  buildShiftsListInput,
  canAccessHrSelfService,
  classifyHrActionError,
  evaluateTapGeofenceReadiness,
  formatDecimalString,
  formatMinutesLabel,
  formatShiftMinute,
  formatVietnamClockTime,
  hrFailureMessageKey,
  resolveAttendanceUiState,
  resolveEffectiveAttendanceStatus,
  resolvePhaseGeofenceRequirements,
  resolveTodayShiftBadge,
  shiftWeekStartDate,
  stepYearMonth,
  type HrAttendanceLogView,
  type HrSelfAttendanceListResult,
  type HrSelfGeofencePolicy,
  type HrSelfProfile,
  type HrSelfShiftsResult,
} from '../src/screens/hr/model.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface HrContractExports {
  zHrSelfAttendanceCheckIn: ContractSchema;
  zHrSelfAttendanceCheckOut: ContractSchema;
  zHrSelfAttendanceList: ContractSchema;
  zHrSelfShiftsList: ContractSchema;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const EMP_ID = '00000000-0000-4000-8000-000000000111';
const ENTITY_ID = '00000000-0000-4000-8000-000000000222';
const DEPT_ID = '00000000-0000-4000-8000-000000000333';
const LOG_ID = '00000000-0000-4000-8000-000000000444';
const GEOFENCE_ID = '00000000-0000-4000-8000-000000000555';
const SHIFT_ASSIGN_ID = '00000000-0000-4000-8000-000000000666';
const SHIFT_TEMPLATE_ID = '00000000-0000-4000-8000-000000000777';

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

async function loadHrContract(): Promise<HrContractExports> {
  const url = resolvePackageEntry('packages/kernel-contract');
  return (await import(/* @vite-ignore */ url)) as HrContractExports;
}

function makeLog(overrides: Partial<HrAttendanceLogView> = {}): HrAttendanceLogView {
  return {
    id: LOG_ID,
    legalEntityId: ENTITY_ID,
    employeeId: EMP_ID,
    workDate: '2026-12-17',
    checkedInAt: '2026-12-17T01:05:00.000Z',
    checkedOutAt: null,
    checkInMethod: 'web',
    workedMinutes: null,
    status: 'missing_checkout',
    note: null,
    anomalies: [],
    updatedAt: '2026-12-17T01:05:00.000Z',
    ...overrides,
  };
}

function makeGeofencePolicy(overrides: Partial<HrSelfGeofencePolicy> = {}): HrSelfGeofencePolicy {
  const mode = overrides.enforcementMode ?? 'strict';
  const requireOnCheckout = overrides.requireOnCheckout ?? false;
  const requiresCoordinates = overrides.requiresCoordinates ?? true;
  const requiresWifi = overrides.requiresWifi ?? true;
  return {
    enabledCount: 1,
    requiresCoordinates,
    requiresWifi,
    wifiSsids: ['Ludy-Office', 'Ludy-Guest'],
    enforcementMode: mode,
    requireOnCheckout,
    workplaces: [
      {
        id: GEOFENCE_ID,
        name: 'HQ District 1',
        radiusMeters: 150,
        requiresCoordinates,
        requiresWifi,
        wifiSsid: 'Ludy-Office',
        enforcementMode: mode,
        requireOnCheckout,
      },
    ],
    ...overrides,
  };
}

function extractUseEffectBlocks(source: string): string[] {
  const blocks: string[] = [];
  let idx = source.indexOf('useEffect(');
  while (idx !== -1) {
    let depth = 0;
    let i = idx + 'useEffect'.length;
    let started = false;
    for (; i < source.length; i += 1) {
      const ch = source[i];
      if (ch === '(') {
        depth += 1;
        started = true;
      } else if (ch === ')') {
        depth -= 1;
        if (started && depth === 0) {
          blocks.push(source.slice(idx, i + 1));
          break;
        }
      }
    }
    idx = source.indexOf('useEffect(', i + 1);
  }
  return blocks;
}

function makeAttendanceList(
  overrides: Partial<HrSelfAttendanceListResult> = {},
): HrSelfAttendanceListResult {
  return {
    employeeId: EMP_ID,
    legalEntityId: ENTITY_ID,
    month: '2026-12',
    today: '2026-12-17',
    todayLog: null,
    openLog: null,
    logs: [],
    summary: {
      presentDays: 10,
      halfDays: 1,
      missingCheckoutDays: 0,
      adjustedDays: 0,
      totalWorkedMinutes: 4860,
    },
    ...overrides,
  };
}

function makeProfile(overrides: Partial<HrSelfProfile> = {}): HrSelfProfile {
  return {
    linked: true,
    employeeId: EMP_ID,
    displayName: 'Nguyen Van An',
    legalEntityId: ENTITY_ID,
    legalEntityName: 'Ludy Co., Ltd',
    departmentId: DEPT_ID,
    departmentName: 'Engineering',
    departmentManagerName: 'Tran Thi Binh',
    jobTitle: 'Product Engineer',
    status: 'active',
    hireDate: '2025-01-01',
    endedOn: null,
    managesDepartmentCount: 0,
    managedDepartments: [],
    ...overrides,
  };
}

function makeShiftsResult(overrides: Partial<HrSelfShiftsResult> = {}): HrSelfShiftsResult {
  return {
    employeeId: EMP_ID,
    legalEntityId: ENTITY_ID,
    departmentId: DEPT_ID,
    weekStart: '2026-12-14',
    weekEnd: '2026-12-20',
    assignments: [
      {
        id: SHIFT_ASSIGN_ID,
        legalEntityId: ENTITY_ID,
        employeeId: EMP_ID,
        employeeName: 'Nguyen Van An',
        departmentId: DEPT_ID,
        departmentName: 'Engineering',
        shiftTemplateId: SHIFT_TEMPLATE_ID,
        shiftCode: 'CA_HC',
        shiftName: 'Ca hanh chinh',
        startMinute: 480,
        endMinute: 1020,
        breakMinutes: 60,
        graceLateMinutes: 15,
        graceEarlyMinutes: 15,
        crossesMidnight: false,
        workDate: '2026-12-17',
        note: null,
        publishStatus: 'published',
        publishedAt: '2026-12-13T08:00:00.000Z',
        updatedAt: '2026-12-13T08:00:00.000Z',
      },
    ],
    peerCandidates: [],
    swaps: [],
    ...overrides,
  };
}

describe('LocationPort (PDPL 91/2025/QH15 one-shot tap location)', () => {
  it('returns unavailable when neither expo-location nor navigator.geolocation exists', async () => {
    const port = createLocationPort({
      loadExpoLocation: async () => null,
      getNavigatorGeolocation: () => null,
    });
    expect(await port.isAvailable()).toBe(false);
    expect(await port.requestOneShotCoords()).toEqual({ status: 'unavailable' });
  });

  it('uses expo-location one-shot foreground read and rounds coordinates to 6 decimals', async () => {
    const port = createLocationPort({
      loadExpoLocation: async () => ({
        requestForegroundPermissionsAsync: async () => ({ granted: true, status: 'granted' }),
        hasServicesEnabledAsync: async () => true,
        Accuracy: { Balanced: 3 },
        getCurrentPositionAsync: async () => ({
          coords: { latitude: 10.776889123, longitude: 106.700806456 },
        }),
      }),
      getNavigatorGeolocation: () => null,
    });
    expect(await port.isAvailable()).toBe(true);
    expect(await port.requestOneShotCoords()).toEqual({
      status: 'ok',
      coords: { latitude: 10.776889, longitude: 106.700806 },
    });
  });

  it('maps expo-location denial and disabled services cleanly', async () => {
    const deniedPort = createLocationPort({
      loadExpoLocation: async () => ({
        requestForegroundPermissionsAsync: async () => ({ granted: false, status: 'denied' }),
        getCurrentPositionAsync: async () => ({ coords: { latitude: 10, longitude: 106 } }),
      }),
      getNavigatorGeolocation: () => null,
    });
    expect(await deniedPort.requestOneShotCoords()).toEqual({ status: 'permission-denied' });

    const offPort = createLocationPort({
      loadExpoLocation: async () => ({
        requestForegroundPermissionsAsync: async () => ({ granted: true }),
        hasServicesEnabledAsync: async () => false,
        getCurrentPositionAsync: async () => ({ coords: { latitude: 10, longitude: 106 } }),
      }),
      getNavigatorGeolocation: () => null,
    });
    expect(await offPort.requestOneShotCoords()).toEqual({ status: 'unavailable' });

    const timeoutPort = createLocationPort({
      loadExpoLocation: async () => ({
        requestForegroundPermissionsAsync: async () => ({ granted: true }),
        getCurrentPositionAsync: () => new Promise(() => undefined),
      }),
      getNavigatorGeolocation: () => null,
      timeoutMs: 120,
    });
    expect(await timeoutPort.requestOneShotCoords()).toEqual({ status: 'error' });
  });

  it('falls back to navigator.geolocation.getCurrentPosition when expo-location is unavailable', async () => {
    const okPort = createLocationPort({
      loadExpoLocation: async () => null,
      getNavigatorGeolocation: () => ({
        getCurrentPosition(success) {
          success({ coords: { latitude: 21.0285119, longitude: 105.8048172 } });
        },
      }),
    });
    expect(await okPort.isAvailable()).toBe(true);
    expect(await okPort.requestOneShotCoords()).toEqual({
      status: 'ok',
      coords: { latitude: 21.028512, longitude: 105.804817 },
    });

    const deniedPort = createLocationPort({
      loadExpoLocation: async () => null,
      getNavigatorGeolocation: () => ({
        getCurrentPosition(_success, error) {
          error?.({ code: 1 });
        },
      }),
    });
    expect(await deniedPort.requestOneShotCoords()).toEqual({ status: 'permission-denied' });

    const timeoutPort = createLocationPort({
      loadExpoLocation: async () => null,
      getNavigatorGeolocation: () => ({
        getCurrentPosition(_success, error) {
          error?.({ code: 3 });
        },
      }),
    });
    expect(await timeoutPort.requestOneShotCoords()).toEqual({ status: 'error' });
  });

  it('keeps default deviceLocation import indirect and strictly non-watching', () => {
    expect(typeof deviceLocation.isAvailable).toBe('function');
    expect(typeof deviceLocation.requestOneShotCoords).toBe('function');

    const locationSrc = readFileSync(join(MOBILE_ROOT, 'src', 'platform', 'location.ts'), 'utf8');
    expect(locationSrc).toContain("const modName: string = 'expo-location'");
    expect(locationSrc).not.toMatch(/watchPositionAsync|startLocationUpdatesAsync|watchPosition/);

    const viewSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrAttendanceView.tsx'),
      'utf8',
    );
    expect(viewSrc).toContain('requestOneShotCoords');
    const effectBlocks = extractUseEffectBlocks(viewSrc);
    expect(effectBlocks.length).toBeGreaterThan(0);
    for (const block of effectBlocks) {
      expect(block).not.toContain('requestOneShotCoords');
      expect(block).not.toContain('locationPort');
    }
  });
});

describe('HR mobile model helpers, roles, decimal strings, shifts, and errors', () => {
  it('enforces STAFF_ROLES access and classifies HR/geofence errors accurately', () => {
    expect(canAccessHrSelfService('owner')).toBe(true);
    expect(canAccessHrSelfService('admin')).toBe(true);
    expect(canAccessHrSelfService('member')).toBe(true);
    expect(canAccessHrSelfService('viewer')).toBe(false);

    expect(classifyHrActionError({ code: 'HR_SELF_NOT_LINKED', status: 403 }).reason).toBe('not-linked');
    expect(classifyHrActionError({ code: 'MODULE_OFF', status: 404 }).reason).toBe('module-disabled');
    expect(classifyHrActionError({ code: 'FORBIDDEN', status: 403 }).reason).toBe('forbidden');
    expect(classifyHrActionError({ code: 'NOT_FOUND', status: 404 }).reason).toBe('not-found');
    expect(classifyHrActionError({ code: 'STEP_UP_REQUIRED', status: 403 }).reason).toBe('kernel-step-up');
    expect(classifyHrActionError({ code: 'MFA_REQUIRED', status: 403 }).reason).toBe('kernel-step-up');
    expect(classifyHrActionError({ code: 'UNAUTHORIZED', status: 401 }).reason).toBe('auth');
    expect(classifyHrActionError({ code: 'HR_ATTENDANCE_ALREADY_CHECKED_IN', status: 409 }).reason).toBe(
      'already-checked-in',
    );
    expect(classifyHrActionError({ code: 'HR_ATTENDANCE_QR_INVALID', status: 400 }).reason).toBe('qr-invalid');
    expect(classifyHrActionError({ code: 'HR_ATTENDANCE_GEOFENCE_REQUIRED', status: 422 }).reason).toBe(
      'geofence-required',
    );
    expect(classifyHrActionError({ code: 'HR_ATTENDANCE_OUT_OF_ZONE', status: 422 }).reason).toBe('out-of-zone');
    expect(classifyHrActionError(new TypeError('Failed to fetch')).reason).toBe('offline');

    expect(hrFailureMessageKey('geofence-required', 'strict')).toBe('hr.attendance.error.geofenceRequired');
    expect(hrFailureMessageKey('geofence-required', 'advisory')).toBe(
      'hr.attendance.error.geofenceRequiredAdvisory',
    );
    expect(hrFailureMessageKey('out-of-zone', 'strict')).toBe('hr.attendance.error.outOfZone');
    expect(hrFailureMessageKey('out-of-zone', 'advisory')).toBe('hr.attendance.error.outOfZoneAdvisory');
  });

  it('computes decimal-string sums with BigInt and formats shift/clock times cleanly', () => {
    expect(addDecimalStrings(['9999999999999.99', '0.01'])).toBe('10000000000000');
    expect(addDecimalStrings(['12.50', '-2.25', '0.125'])).toBe('10.375');
    expect(formatDecimalString('1500000.5', 'vi')).toBe('1.500.000,5');
    expect(formatDecimalString('1500000.5', 'en')).toBe('1,500,000.5');

    expect(formatMinutesLabel(0)).toBe('0h');
    expect(formatMinutesLabel(510)).toBe('8h 30m');
    expect(formatShiftMinute(480)).toBe('08:00');
    expect(formatShiftMinute(1320)).toBe('22:00');
    expect(formatVietnamClockTime('2026-12-17T01:30:00.000Z')).toBe('08:30');
    expect(shiftWeekStartDate('2026-12-17')).toBe('2026-12-14');
    expect(shiftWeekStartDate('2026-12-20')).toBe('2026-12-14');
    expect(stepYearMonth('2026-01', -1)).toBe('2025-12');
    expect(stepYearMonth('2026-12', 1)).toBe('2027-01');
  });

  it('resolves today shift badges including overnight crossesMidnight shifts', () => {
    const dayShift = resolveTodayShiftBadge(makeShiftsResult(), '2026-12-17');
    expect(dayShift).toEqual({
      workDate: '2026-12-17',
      shiftCode: 'CA_HC',
      shiftName: 'Ca hanh chinh',
      startMinute: 480,
      endMinute: 1020,
      crossesMidnight: false,
      windowLabel: '08:00 - 17:00',
    });

    const nightShift = resolveTodayShiftBadge(
      makeShiftsResult({
        assignments: [
          {
            ...makeShiftsResult().assignments[0]!,
            shiftCode: 'CA_DEM',
            shiftName: 'Ca dem',
            startMinute: 1320,
            endMinute: 360,
            crossesMidnight: true,
          },
        ],
      }),
      '2026-12-17',
    );
    expect(nightShift?.crossesMidnight).toBe(true);
    expect(nightShift?.windowLabel).toBe('22:00 - 06:00 (+1)');
  });

  it('resolves overnight openLog checkout state and advisory vs strict geofence readiness', () => {
    const overnightLog = makeLog({
      workDate: '2026-12-16',
      checkedInAt: '2026-12-16T15:00:00.000Z',
    });
    const state = resolveAttendanceUiState(
      makeAttendanceList({
        today: '2026-12-17',
        todayLog: null,
        openLog: overnightLog,
        geofencePolicy: makeGeofencePolicy({ requireOnCheckout: true }),
      }),
      'active',
    );
    expect(state.isOvernightOpen).toBe(true);
    expect(state.canCheckOut).toBe(true);
    expect(state.canCheckIn).toBe(false);
    expect(state.activeOpenLog?.workDate).toBe('2026-12-16');
    expect(state.showGeofencePrompt).toBe(true);

    expect(
      resolveEffectiveAttendanceStatus(makeLog({ workDate: '2026-12-17', checkedOutAt: null }), '2026-12-17'),
    ).toBe('checked_in_open');
    expect(
      resolveEffectiveAttendanceStatus(makeLog({ workDate: '2026-12-16', checkedOutAt: null }), '2026-12-17'),
    ).toBe('missing_checkout');

    expect(
      evaluateTapGeofenceReadiness({
        showGeofencePrompt: true,
        geofencePolicy: makeGeofencePolicy({ enforcementMode: 'strict' }),
        coords: null,
        wifiSsid: '',
        wifiBssid: '',
      }),
    ).toEqual({ canSubmit: false, gpsNotice: 'strict' });

    expect(
      evaluateTapGeofenceReadiness({
        showGeofencePrompt: true,
        geofencePolicy: makeGeofencePolicy({ enforcementMode: 'advisory' }),
        coords: null,
        wifiSsid: '',
        wifiBssid: '',
      }),
    ).toEqual({ canSubmit: true, gpsNotice: 'advisory' });

    expect(
      evaluateTapGeofenceReadiness({
        showGeofencePrompt: true,
        geofencePolicy: makeGeofencePolicy({ enforcementMode: 'strict' }),
        coords: null,
        wifiSsid: 'Ludy-Office',
        wifiBssid: '',
      }),
    ).toEqual({ canSubmit: true, gpsNotice: null });

    const mixedPolicy = makeGeofencePolicy({
      enforcementMode: 'strict',
      requireOnCheckout: true,
      workplaces: [
        {
          id: GEOFENCE_ID,
          name: 'Strict HQ',
          radiusMeters: 100,
          requiresCoordinates: true,
          requiresWifi: false,
          wifiSsid: null,
          enforcementMode: 'strict',
          requireOnCheckout: false,
        },
        {
          id: DEPT_ID,
          name: 'Advisory Branch',
          radiusMeters: 200,
          requiresCoordinates: true,
          requiresWifi: false,
          wifiSsid: null,
          enforcementMode: 'advisory',
          requireOnCheckout: true,
        },
      ],
    });
    expect(
      evaluateTapGeofenceReadiness({
        showGeofencePrompt: true,
        geofencePolicy: mixedPolicy,
        coords: null,
        wifiSsid: '',
        wifiBssid: '',
        phase: 'checkin',
      }),
    ).toEqual({ canSubmit: false, gpsNotice: 'strict' });
    expect(
      evaluateTapGeofenceReadiness({
        showGeofencePrompt: true,
        geofencePolicy: mixedPolicy,
        coords: null,
        wifiSsid: '',
        wifiBssid: '',
        phase: 'checkout',
      }),
    ).toEqual({ canSubmit: true, gpsNotice: 'advisory' });
    expect(resolvePhaseGeofenceRequirements(mixedPolicy, 'checkin')).toEqual({
      requiresCoordinates: true,
      requiresWifi: false,
      isStrict: true,
    });
    expect(resolvePhaseGeofenceRequirements(mixedPolicy, 'checkout')).toEqual({
      requiresCoordinates: true,
      requiresWifi: false,
      isStrict: false,
    });
  });
});

describe('HR attendance RPC actions', () => {
  it('short-circuits offline calls and passes step-up/auth errors to onKernelError', async () => {
    const profileGet = vi.fn();
    const client = { hr: { self: { profile: { get: profileGet } } } } as unknown as LudyClient;

    expect(await loadHrSelfProfile({ client, isOffline: true })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(profileGet).not.toHaveBeenCalled();

    const onKernelError = vi.fn();
    profileGet.mockRejectedValueOnce({ code: 'STEP_UP_REQUIRED', status: 403 });
    const stepUpRes = await loadHrSelfProfile({ client, onKernelError });
    expect(stepUpRes).toMatchObject({ ok: false, reason: 'kernel-step-up' });
    expect(onKernelError).toHaveBeenCalledTimes(1);

    profileGet.mockResolvedValueOnce(makeProfile({ linked: false, employeeId: null }));
    const unlinkedRes = await loadHrSelfProfile({ client });
    expect(unlinkedRes).toMatchObject({ ok: true, value: { linked: false } });
  });

  it('executes attendance list, shifts list, web/qr check-in, and overnight checkout', async () => {
    const checkIn = vi.fn(async () => makeLog());
    const checkOut = vi.fn(async () =>
      makeLog({
        workDate: '2026-12-16',
        checkedOutAt: '2026-12-16T23:00:00.000Z',
        workedMinutes: 480,
        status: 'present',
      }),
    );
    const list = vi.fn(async () => makeAttendanceList());
    const shiftsList = vi.fn(async () => makeShiftsResult());

    const client = {
      hr: {
        self: {
          attendance: { checkIn, checkOut, list },
          shifts: { list: shiftsList },
        },
      },
    } as unknown as LudyClient;

    const listRes = await loadHrAttendanceList({ client }, { month: '2026-12' });
    expect(listRes.ok).toBe(true);
    expect(list).toHaveBeenCalledWith({ month: '2026-12' });

    const shiftsRes = await loadHrSelfShifts({ client }, { weekStart: '2026-12-14' });
    expect(shiftsRes.ok).toBe(true);
    expect(shiftsList).toHaveBeenCalledWith({ weekStart: '2026-12-14' });

    const missingQr = await submitHrCheckIn({ client }, { method: 'qr', qrToken: '   ' });
    expect(missingQr).toEqual({ ok: false, reason: 'qr-required' });
    expect(checkIn).not.toHaveBeenCalled();

    const qrRes = await submitHrCheckIn(
      { client },
      {
        method: 'qr',
        qrToken: 'qr-office-123',
        coords: { latitude: 10.776889, longitude: 106.700806 },
        wifiSsid: 'Ludy-Office',
      },
    );
    expect(qrRes.ok).toBe(true);
    expect(checkIn).toHaveBeenCalledWith({
      method: 'qr',
      qrToken: 'qr-office-123',
      latitude: 10.776889,
      longitude: 106.700806,
      wifiSsid: 'Ludy-Office',
    });

    const outRes = await submitHrCheckOut(
      { client },
      {
        workDate: '2026-12-16',
        note: 'Overnight finish',
      },
    );
    expect(outRes.ok).toBe(true);
    expect(checkOut).toHaveBeenCalledWith({
      workDate: '2026-12-16',
      note: 'Overnight finish',
    });

    checkIn.mockRejectedValueOnce({ code: 'HR_ATTENDANCE_OUT_OF_ZONE', status: 422 });
    expect(await submitHrCheckIn({ client }, { method: 'web' })).toMatchObject({
      ok: false,
      reason: 'out-of-zone',
    });
  });
});

describe('Org-switch/lock purge, UI wiring, and @ludy/kernel-contract sync', () => {
  it('removes hr queries in App.tsx when inactive or switching orgs and wires hr tab in screens.tsx', () => {
    const appSrc = readFileSync(join(MOBILE_ROOT, 'src', 'App.tsx'), 'utf8');
    const matches = appSrc.match(/queryClient\.removeQueries\(\{\s*queryKey:\s*\['hr'\]\s*\}\)/g) ?? [];
    expect(matches.length).toBeGreaterThanOrEqual(2);

    const screensSrc = readFileSync(join(MOBILE_ROOT, 'src', 'ui', 'screens.tsx'), 'utf8');
    expect(screensSrc).toContain("'hr'");
    expect(screensSrc).toContain('HrWorkspaceScreen');
    expect(screensSrc).toContain("activeTab === 'hr'");

    const workspaceSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrWorkspaceScreen.tsx'),
      'utf8',
    );
    expect(workspaceSrc).toContain("id: 'attendance'");

    for (const rel of [
      'src/platform/location.ts',
      'src/screens/hr/model.ts',
      'src/screens/hr/attendance-actions.ts',
      'src/screens/hr/HrAttendanceView.tsx',
      'src/screens/hr/HrWorkspaceScreen.tsx',
      'src/screens/hr/i18n-hr.ts',
    ]) {
      const content = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      const codeOnly = content
        .split('\n')
        .filter((line) => !line.trim().startsWith('//'))
        .join('\n');
      expect(content, rel).not.toMatch(/[—–]/);
      expect(codeOnly, rel).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly/i);
    }
    for (const msg of [...Object.values(HR_MESSAGES_VI), ...Object.values(HR_MESSAGES_EN)]) {
      expect(msg).not.toMatch(/[—–]/);
      expect(msg).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly/i);
    }
  });

  it('validates built RPC inputs directly against @ludy/kernel-contract Zod schemas', async () => {
    const contract = await loadHrContract();

    const webCheckIn = buildCheckInInput({
      method: 'web',
      note: '  Working at HQ  ',
      coords: { latitude: 10.776889, longitude: 106.700806 },
      wifiSsid: 'Ludy-Office',
      wifiBssid: 'aa:bb:cc:dd:ee:ff',
    });
    expect(webCheckIn.ok).toBe(true);
    if (webCheckIn.ok) {
      expect(contract.zHrSelfAttendanceCheckIn.safeParse(webCheckIn.payload).success).toBe(true);
    }

    const qrCheckIn = buildCheckInInput({
      method: 'qr',
      qrToken: 'token-abc-123',
      note: '   ',
    });
    expect(qrCheckIn.ok).toBe(true);
    if (qrCheckIn.ok) {
      expect(contract.zHrSelfAttendanceCheckIn.safeParse(qrCheckIn.payload).success).toBe(true);
    }

    const checkOutToday = buildCheckOutInput({});
    expect(contract.zHrSelfAttendanceCheckOut.safeParse(checkOutToday).success).toBe(true);

    const checkOutOvernight = buildCheckOutInput({
      workDate: '2026-12-16',
      note: 'Completed night shift',
      coords: { latitude: 10.776889, longitude: 106.700806 },
      wifiSsid: 'Ludy-Office',
    });
    expect(contract.zHrSelfAttendanceCheckOut.safeParse(checkOutOvernight).success).toBe(true);

    expect(contract.zHrSelfAttendanceList.safeParse(buildAttendanceListInput('2026-12')).success).toBe(true);
    expect(contract.zHrSelfAttendanceList.safeParse(buildAttendanceListInput('bad-month')).success).toBe(true);

    expect(contract.zHrSelfShiftsList.safeParse(buildShiftsListInput('2026-12-14')).success).toBe(true);
    expect(contract.zHrSelfShiftsList.safeParse(buildShiftsListInput(null)).success).toBe(true);
  });
});
