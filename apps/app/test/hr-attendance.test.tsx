// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  vietnamMonth,
  type HrAttendanceListResult,
  type HrEmployeeSummary,
  type HrOrgHolidayListResult,
  type HrOvertimeSettings,
  type HrOvertimeYtdSummaryResult,
  type HrRunSummary,
  type HrSelfAttendanceListResult,
} from '@ludy/kernel-contract';
import { HrAttendanceCheckinCard } from '../src/components/hr-attendance-checkin-card.tsx';
import {
  HrAnnualOvertimeCapPanel,
  HrHolidayCalendarPanel,
} from '../src/components/hr-stage11a-holiday-ot-panels.tsx';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  HrAttendancePage,
  buildAttendanceAdjustInput,
  entitySwitchResetState,
  resolveAdjustmentTimestamps,
  shouldApplyRotatedQr,
  shouldShowRotatedQr,
} from '../src/routes/hr-attendance.tsx';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'demo-org' }),
  Link: ({ children, ...rest }: Record<string, unknown>) => <a {...rest}>{children as never}</a>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC({ defaultOptions: { queries: { retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') {
          return () => ({ mutationFn: vi.fn() });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

function wrap(ui: React.ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

function collectLeafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectLeafKeys(v as Record<string, unknown>, next));
    } else {
      out.push(next);
    }
  }
  return out.sort();
}

describe('HR Stage 5C Attendance UI (#4447)', () => {
  const month = vietnamMonth(new Date());

  beforeEach(() => {
    cache.current.clear();
  });

  it('keeps bilingual vi/en keys in lockstep across hrMy.attendance and hrAttendance without em dashes', () => {
    expect(collectLeafKeys(viMessages.hrMy.attendance)).toEqual(collectLeafKeys(enMessages.hrMy.attendance));
    expect(collectLeafKeys(viMessages.hrAttendance)).toEqual(collectLeafKeys(enMessages.hrAttendance));
    const dump = JSON.stringify({
      viSelf: viMessages.hrMy.attendance,
      enSelf: enMessages.hrMy.attendance,
      viAdmin: viMessages.hrAttendance,
      enAdmin: enMessages.hrAttendance,
    });
    expect(dump).not.toContain('\u2014');
  });

  it('renders self-service check-in state, open check-out state, and completed shift summary', () => {
    const notCheckedIn: HrSelfAttendanceListResult = {
      employeeId: '00000000-0000-7000-8000-000000000010',
      legalEntityId: '00000000-0000-7000-8000-000000000001',
      month,
      today: `${month}-18`,
      todayLog: null,
      openLog: null,
      logs: [],
      summary: { presentDays: 0, halfDays: 0, missingCheckoutDays: 0, adjustedDays: 0, totalWorkedMinutes: 0 },
    };
    cache.current.setQueryData(['hr', 'self', 'attendance', 'list', { month }], notCheckedIn);

    const html1 = wrap(<HrAttendanceCheckinCard enabled />, 'vi');
    expect(html1).toContain('data-testid="hr-my-checkin-btn"');
    expect(html1).toContain('data-testid="hr-my-checkin-qr-toggle"');
    expect(html1).toContain('data-testid="hr-my-attendance-empty"');

    const checkedInOpen: HrSelfAttendanceListResult = {
      ...notCheckedIn,
      todayLog: {
        id: '00000000-0000-7000-8000-000000000020',
        legalEntityId: notCheckedIn.legalEntityId,
        employeeId: notCheckedIn.employeeId,
        workDate: `${month}-18`,
        checkedInAt: `${month}-18T01:30:00.000Z`,
        checkedOutAt: null,
        checkInMethod: 'qr',
        workedMinutes: null,
        status: 'missing_checkout',
        note: null,
        anomalies: [],
        updatedAt: `${month}-18T01:30:00.000Z`,
      },
      openLog: {
        id: '00000000-0000-7000-8000-000000000020',
        legalEntityId: notCheckedIn.legalEntityId,
        employeeId: notCheckedIn.employeeId,
        workDate: `${month}-18`,
        checkedInAt: `${month}-18T01:30:00.000Z`,
        checkedOutAt: null,
        checkInMethod: 'qr',
        workedMinutes: null,
        status: 'missing_checkout',
        note: null,
        anomalies: [],
        updatedAt: `${month}-18T01:30:00.000Z`,
      },
      logs: [],
    };
    cache.current.setQueryData(['hr', 'self', 'attendance', 'list', { month }], checkedInOpen);
    const html2 = wrap(<HrAttendanceCheckinCard enabled />, 'vi');
    expect(html2).toContain('data-testid="hr-my-checkout-btn"');
    expect(html2).toContain('08:30');
    expect(html2).toContain(viMessages.hrMy.attendance.methods.qr);

    // Overnight open shift (yesterday open while todayLog is null) surfaces Checkout cleanly
    const overnightOpen: HrSelfAttendanceListResult = {
      ...notCheckedIn,
      todayLog: null,
      openLog: {
        ...checkedInOpen.todayLog!,
        workDate: `${month}-17`,
        checkedInAt: `${month}-17T15:00:00.000Z`,
      },
    };
    cache.current.setQueryData(['hr', 'self', 'attendance', 'list', { month }], overnightOpen);
    const htmlOvernight = wrap(<HrAttendanceCheckinCard enabled />, 'vi');
    expect(htmlOvernight).toContain('data-testid="hr-my-attendance-overnight"');
    expect(htmlOvernight).toContain('data-testid="hr-my-checkout-btn"');
    expect(htmlOvernight).not.toContain('data-testid="hr-my-checkin-btn"');

    const completed: HrSelfAttendanceListResult = {
      ...notCheckedIn,
      todayLog: {
        ...checkedInOpen.todayLog!,
        checkedOutAt: `${month}-18T10:30:00.000Z`,
        workedMinutes: 540,
        status: 'present',
      },
      openLog: null,
      logs: [
        {
          ...checkedInOpen.todayLog!,
          checkedOutAt: `${month}-18T10:30:00.000Z`,
          workedMinutes: 540,
          status: 'present',
        },
        {
          id: '00000000-0000-7000-8000-000000000021',
          legalEntityId: notCheckedIn.legalEntityId,
          employeeId: notCheckedIn.employeeId,
          workDate: `${month}-17`,
          checkedInAt: `${month}-17T01:30:00.000Z`,
          checkedOutAt: null,
          checkInMethod: 'web',
          workedMinutes: null,
          status: 'missing_checkout',
          note: null,
          anomalies: ['missing_checkout'],
          updatedAt: `${month}-17T01:30:00.000Z`,
        },
      ],
      summary: { presentDays: 1, halfDays: 0, missingCheckoutDays: 1, adjustedDays: 0, totalWorkedMinutes: 540 },
    };
    cache.current.setQueryData(['hr', 'self', 'attendance', 'list', { month }], completed);
    const html3 = wrap(<HrAttendanceCheckinCard enabled />, 'en');
    expect(html3).toContain('9h');
    expect(html3).toContain('08:30');
    expect(html3).toContain('17:30');
    expect(html3).toContain(enMessages.hrMy.attendance.anomalies.missing_checkout);
  });

  it('renders admin attendance management sheet, anomalies, QR card, and payroll rollup trigger', () => {
    const empId = '00000000-0000-7000-8000-000000000010';
    const leId = '00000000-0000-7000-8000-000000000001';
    const logId = '00000000-0000-7000-8000-000000000030';
    const runId = '00000000-0000-7000-8000-000000000040';

    const adminList: HrAttendanceListResult = {
      month,
      today: `${month}-18`,
      legalEntityId: leId,
      logs: [
        {
          id: logId,
          legalEntityId: leId,
          employeeId: empId,
          employeeName: 'Nguyễn Thị Lan',
          payBasis: 'monthly',
          workDate: `${month}-16`,
          checkedInAt: `${month}-16T01:30:00.000Z`,
          checkedOutAt: `${month}-16T13:30:00.000Z`,
          checkInMethod: 'qr',
          workedMinutes: 720,
          status: 'present',
          note: 'Làm thêm dự án',
          anomalies: ['long_day'],
          updatedAt: `${month}-16T13:30:00.000Z`,
        },
      ],
      anomalies: [
        {
          logId,
          employeeId: empId,
          employeeName: 'Nguyễn Thị Lan',
          workDate: `${month}-16`,
          kind: 'long_day',
          workedMinutes: 720,
          status: 'present',
        },
      ],
      qrConfig: {
        configured: true,
        activeConfigId: '00000000-0000-7000-8000-000000000050',
        legalEntityId: leId,
        rotatedAt: '2026-11-01T00:00:00.000Z',
      },
    };

    const employees: HrEmployeeSummary[] = [
      {
        id: empId,
        legalEntityId: leId,
        displayName: 'Nguyễn Thị Lan',
        departmentId: null,
        departmentName: null,
        jobTitle: 'Kế toán',
        linkedUserId: null,
        linkedMemberName: null,
        status: 'active',
        endedOn: null,
        isForeign: false,
        workPermitExempt: true,
        workPermitExpiresOn: null,
        hasWorkPermitNumber: false,
        current: null,
        hasIdentityNumber: false,
        hasAccountNumber: false,
        contractAlerts: [],
      },
    ];

    const runs: HrRunSummary[] = [
      {
        id: runId,
        legalEntityId: leId,
        month,
        status: 'draft',
        workingDays: '26',
        lines: 1,
        refused: 0,
        totals: {
          gross: '15000000',
          employeeInsurance: '1575000',
          employerInsurance: '3225000',
          unionFee: '300000',
          taxableIncome: '15000000',
          pit: '0',
          net: '13425000',
          employerCost: '18525000',
        },
        approvedAt: null,
      },
    ];

    cache.current.setQueryData(['me', 'get', {}], { orgs: [{ slug: 'demo-org', role: 'admin' }] });
    cache.current.setQueryData(['legalEntities', 'list', {}], [{ id: leId, name: 'Công ty TNHH Ludy', isDefault: true }]);
    cache.current.setQueryData(['hr', 'attendance', 'list', { month, anomaliesOnly: false }], adminList);
    cache.current.setQueryData(['hr', 'payroll', 'employees', 'list', {}], employees);
    cache.current.setQueryData(['hr', 'payroll', 'runs', 'list', { limit: 60 }], runs);

    const html = wrap(<HrAttendancePage />, 'vi');
    expect(html).toContain('data-testid="hr-attendance-qr-card"');
    expect(html).toContain('data-testid="hr-attendance-qr-rotate"');
    expect(html).toContain('data-testid="hr-attendance-anomalies-ask"');
    expect(html).toContain('data-testid="hr-attendance-rollup-btn"');
    expect(html).toContain('Nguyễn Thị Lan');
    expect(html).toContain('12h');
    expect(html).toContain('Ca dài (&gt; 10h)');
    expect(html).toContain(`aria-label="Điều chỉnh chấm công của Nguyễn Thị Lan ngày ${month}-16"`);

    // #5234: active tab sets aria-controls to its rendered tabpanel; inactive tab omits aria-controls to avoid dangling reference.
    expect(html).toMatch(/id="hr-attendance-tab-attendance"[^>]*aria-selected="true"[^>]*aria-controls="hr-attendance-tabpanel-attendance"/);
    expect(html).toContain('id="hr-attendance-tabpanel-attendance"');
    const shiftsTabMatch = /<button[^>]*id="hr-attendance-tab-shifts"[^>]*>/.exec(html);
    expect(shiftsTabMatch?.[0]).toBeTruthy();
    expect(shiftsTabMatch?.[0]).toContain('aria-selected="false"');
    expect(shiftsTabMatch?.[0]).not.toContain('aria-controls');
  });

  it('blocks viewers and non-admin members from rendering the attendance admin screen, and renders LoadError on meQ error', () => {
    for (const role of ['viewer', 'member'] as const) {
      cache.current.clear();
      cache.current.setQueryData(['me', 'get', {}], { orgs: [{ slug: 'demo-org', role }] });
      const html = wrap(<HrAttendancePage />, 'vi');
      expect(html).toContain('data-testid="hr-attendance-forbidden"');
      expect(html).not.toContain('data-testid="hr-attendance-qr-card"');
      expect(html).not.toContain('data-testid="hr-attendance-qr-rotate"');
      expect(html).not.toContain('data-testid="hr-attendance-rollup-btn"');
    }

    // #7048: meQ failure must render retryable <LoadError>, never false forbidden
    cache.current.clear();
    const meQuery = cache.current.getQueryCache().build(cache.current, {
      queryKey: ['me', 'get', {}],
      queryFn: () => Promise.reject(new Error('Session fetch failed')),
    });
    meQuery.setState({
      ...meQuery.state,
      status: 'error',
      fetchStatus: 'idle',
      error: new Error('Session fetch failed'),
      errorUpdateCount: 1,
      errorUpdatedAt: Date.now(),
    });
    const errorHtml = wrap(<HrAttendancePage />, 'vi');
    expect(errorHtml).toContain('data-testid="load-error"');
    expect(errorHtml).toContain('data-testid="load-error-retry"');
    expect(errorHtml).not.toContain('data-testid="hr-attendance-forbidden"');
  });

  it('guards stale async QR rotation across entity switches, resets open adjustment drafts on entity change, and respects explicit null openLog', () => {
    expect(shouldApplyRotatedQr('le-1', 'le-1')).toBe(true);
    expect(shouldApplyRotatedQr('', 'le-1')).toBe(true);
    expect(shouldApplyRotatedQr('le-2', 'le-1')).toBe(false);

    expect(entitySwitchResetState('le-2')).toEqual({
      selectedEntityId: 'le-2',
      rotatedQr: null,
      copiedUrl: false,
      lyBrief: null,
      rollupResult: null,
      adjustOpen: false,
      editingRow: null,
      adjNote: '',
      adjEmpId: '',
    });

    // Explicit openLog: null (ended employee) must not fall back to todayLog checkout button
    const endedRes: HrSelfAttendanceListResult = {
      employeeId: '00000000-0000-7000-8000-000000000010',
      legalEntityId: '00000000-0000-7000-8000-000000000001',
      month,
      today: `${month}-22`,
      todayLog: {
        id: '00000000-0000-7000-8000-000000000099',
        legalEntityId: '00000000-0000-7000-8000-000000000001',
        employeeId: '00000000-0000-7000-8000-000000000010',
        workDate: `${month}-22`,
        checkedInAt: `${month}-22T01:30:00.000Z`,
        checkedOutAt: null,
        checkInMethod: 'web',
        workedMinutes: null,
        status: 'missing_checkout',
        note: null,
        anomalies: [],
        updatedAt: `${month}-22T01:30:00.000Z`,
      },
      openLog: null,
      logs: [],
      summary: {
        presentDays: 0,
        halfDays: 0,
        missingCheckoutDays: 1,
        adjustedDays: 0,
        totalWorkedMinutes: 0,
      },
    };
    cache.current.setQueryData(['hr', 'self', 'attendance', 'list', { month }], endedRes);
    const endedHtml = wrap(<HrAttendanceCheckinCard enabled />, 'vi');
    expect(endedHtml).not.toContain('data-testid="hr-my-checkout-btn"');

    // Multi-entity admin view renders legal entity switcher
    cache.current.setQueryData(['me', 'get', {}], { orgs: [{ slug: 'demo-org', role: 'owner' }] });
    cache.current.setQueryData(['legalEntities', 'list', {}], [
      { id: '00000000-0000-7000-8000-000000000010', name: 'Chi nhánh HCM', isDefault: true },
      { id: '00000000-0000-7000-8000-000000000011', name: 'Chi nhánh HN', isDefault: false },
    ]);
    const multiEntityHtml = wrap(<HrAttendancePage />, 'vi');
    expect(multiEntityHtml).toContain('data-testid="hr-attendance-entity"');
    expect(multiEntityHtml).toContain('Chi nhánh HCM');
    expect(multiEntityHtml).toContain('Chi nhánh HN');

    // Note-only edit preserves exact instants while changing check-in recalculates overnight checkout
    const row0830 = {
      employeeId: 'emp-1',
      workDate: '2026-09-10',
      checkedInAt: '2026-09-10T01:30:45.000Z',
      checkedOutAt: '2026-09-10T10:30:20.000Z',
    };
    expect(
      resolveAdjustmentTimestamps({
        editingRow: row0830,
        employeeId: 'emp-1',
        workDate: '2026-09-10',
        checkedInTime: '08:30',
        checkedOutTime: '17:30',
      }),
    ).toEqual({
      checkedInAt: '2026-09-10T01:30:45.000Z',
      checkedOutAt: '2026-09-10T10:30:20.000Z',
    });
    expect(
      resolveAdjustmentTimestamps({
        editingRow: row0830,
        employeeId: 'emp-1',
        workDate: '2026-09-10',
        checkedInTime: '22:00',
        checkedOutTime: '17:30',
      }),
    ).toEqual({
      checkedInAt: '2026-09-10T15:00:00.000Z',
      checkedOutAt: '2026-09-11T10:30:00.000Z',
    });

    // Rotated QR visibility keeps poster during its own refresh, hides immediately when another manager supersedes it
    expect(
      shouldShowRotatedQr({
        currentEntityId: 'le-1',
        rotatedQr: { configId: 'cfg-2', legalEntityId: 'le-1', previousConfigId: 'cfg-1' },
        qrConfig: { configured: true, activeConfigId: 'cfg-1', legalEntityId: 'le-1' },
      }),
    ).toBe(true);
    expect(
      shouldShowRotatedQr({
        currentEntityId: 'le-1',
        rotatedQr: { configId: 'cfg-2', legalEntityId: 'le-1', previousConfigId: 'cfg-1' },
        qrConfig: { configured: true, activeConfigId: 'cfg-2', legalEntityId: 'le-1' },
      }),
    ).toBe(true);
    expect(
      shouldShowRotatedQr({
        currentEntityId: 'le-1',
        rotatedQr: { configId: 'cfg-2', legalEntityId: 'le-1', previousConfigId: 'cfg-1' },
        qrConfig: { configured: true, activeConfigId: 'cfg-3', legalEntityId: 'le-1' },
      }),
    ).toBe(false);
    expect(
      shouldShowRotatedQr({
        currentEntityId: 'le-1',
        rotatedQr: { configId: 'cfg-1', legalEntityId: 'le-1', previousConfigId: null },
        qrConfig: { configured: false, activeConfigId: null, legalEntityId: 'le-1' },
        isRefreshing: true,
      }),
    ).toBe(true);
    expect(
      shouldShowRotatedQr({
        currentEntityId: 'le-1',
        rotatedQr: { configId: 'cfg-1', legalEntityId: 'le-1', previousConfigId: null },
        qrConfig: { configured: false, activeConfigId: null, legalEntityId: 'le-1' },
        isRefreshing: false,
      }),
    ).toBe(false);

    // Adjust payload forwards expectedUpdatedAt for matching edit row and omits it for new/other targets
    expect(
      buildAttendanceAdjustInput({
        editingRow: { ...row0830, updatedAt: '2026-09-10T10:30:20.000Z' },
        employeeId: 'emp-1',
        workDate: '2026-09-10',
        checkedInTime: '08:30',
        checkedOutTime: '17:30',
        checkInMethod: 'manual',
        status: 'adjusted',
        note: '  Ghi chú điều chỉnh  ',
      }),
    ).toEqual({
      employeeId: 'emp-1',
      workDate: '2026-09-10',
      checkedInAt: '2026-09-10T01:30:45.000Z',
      checkedOutAt: '2026-09-10T10:30:20.000Z',
      checkInMethod: 'manual',
      status: 'adjusted',
      note: 'Ghi chú điều chỉnh',
      expectedUpdatedAt: '2026-09-10T10:30:20.000Z',
    });
    expect(
      buildAttendanceAdjustInput({
        editingRow: { ...row0830, updatedAt: '2026-09-10T10:30:20.000Z' },
        employeeId: 'emp-2',
        workDate: '2026-09-10',
        checkedInTime: '08:30',
        checkedOutTime: '17:30',
        checkInMethod: 'manual',
        status: 'adjusted',
        note: '',
      }).expectedUpdatedAt,
    ).toBeUndefined();
  });

  it('renders Stage 8B opt-in geofence consent prompt, 44px mobile touch targets, admin geofence config panel, and exception review controls (#5423)', async () => {
    const { readFileSync } = await import('node:fs');
    const checkinSrc = readFileSync(
      new URL('../src/components/hr-attendance-checkin-card.tsx', import.meta.url),
      'utf8',
    );
    const panelSrc = readFileSync(
      new URL('../src/components/hr-geofence-panel.tsx', import.meta.url),
      'utf8',
    );
    // Strict PDPL 91/2025/QH15 invariant: zero watchPosition or FaceID/biometric references in attendance UI
    expect(checkinSrc).not.toContain('watchPosition');
    expect(panelSrc).not.toContain('watchPosition');

    const leId = '00000000-0000-7000-8000-000000000001';
    const empId = '00000000-0000-7000-8000-000000000010';
    const geoId = '00000000-0000-7000-8000-000000000077';
    const logId = '00000000-0000-7000-8000-000000000088';

    const selfWithGeofence: HrSelfAttendanceListResult = {
      employeeId: empId,
      legalEntityId: leId,
      month,
      today: `${month}-25`,
      todayLog: null,
      openLog: null,
      logs: [
        {
          id: logId,
          legalEntityId: leId,
          employeeId: empId,
          workDate: `${month}-24`,
          checkedInAt: `${month}-24T01:30:00.000Z`,
          checkedOutAt: `${month}-24T10:30:00.000Z`,
          checkInMethod: 'web',
          workedMinutes: 540,
          status: 'present',
          note: 'Đi gặp khách hàng buổi sáng',
          anomalies: ['out_of_zone'],
          geofenceId: geoId,
          geofenceName: 'Văn phòng Quận 1',
          geofenceStatus: 'out_of_zone',
          geofenceDistanceMeters: 520,
          exceptionStatus: 'pending',
          updatedAt: `${month}-24T10:30:00.000Z`,
        },
      ],
      summary: { presentDays: 1, halfDays: 0, missingCheckoutDays: 0, adjustedDays: 0, totalWorkedMinutes: 540, outOfZoneDays: 1 },
      geofencePolicy: {
        enabledCount: 1,
        requiresCoordinates: true,
        requiresWifi: true,
        wifiSsids: ['Ludy-Q1-5G'],
        enforcementMode: 'advisory',
        requireOnCheckout: false,
        workplaces: [
          {
            id: geoId,
            name: 'Văn phòng Quận 1',
            radiusMeters: 120,
            requiresCoordinates: true,
            requiresWifi: true,
            wifiSsid: 'Ludy-Q1-5G',
            enforcementMode: 'advisory',
            requireOnCheckout: false,
          },
        ],
      },
    };
    cache.current.setQueryData(['hr', 'self', 'attendance', 'list', { month }], selfWithGeofence);
    const selfHtml = wrap(<HrAttendanceCheckinCard enabled />, 'vi');
    expect(selfHtml).toContain('data-testid="hr-my-geofence-prompt"');
    expect(selfHtml).toContain('data-testid="hr-my-geofence-gps-btn"');
    expect(selfHtml).toContain('data-testid="hr-my-wifi-ssid-input"');
    expect(selfHtml).toContain('data-testid="hr-my-wifi-bssid-input"');
    expect(selfHtml).toContain('91/2025/QH15');
    expect(selfHtml).toContain('Ngoài vùng (520m)');
    expect(selfHtml).toContain('Chờ duyệt ngoại lệ');
    expect(selfHtml).toContain('max-md:min-h-11');

    const adminWithGeofence: HrAttendanceListResult = {
      month,
      today: `${month}-25`,
      legalEntityId: leId,
      logs: [
        {
          id: logId,
          legalEntityId: leId,
          employeeId: empId,
          employeeName: 'Phạm Minh Tuấn',
          payBasis: 'monthly',
          workDate: `${month}-24`,
          checkedInAt: `${month}-24T01:30:00.000Z`,
          checkedOutAt: `${month}-24T10:30:00.000Z`,
          checkInMethod: 'web',
          workedMinutes: 540,
          status: 'present',
          note: 'Đi gặp khách hàng',
          anomalies: ['out_of_zone'],
          geofenceId: geoId,
          geofenceName: 'Văn phòng Quận 1',
          geofenceStatus: 'out_of_zone',
          geofenceDistanceMeters: 520,
          exceptionStatus: 'pending',
          updatedAt: `${month}-24T10:30:00.000Z`,
        },
      ],
      anomalies: [
        {
          logId,
          employeeId: empId,
          employeeName: 'Phạm Minh Tuấn',
          workDate: `${month}-24`,
          kind: 'out_of_zone',
          workedMinutes: 540,
          status: 'present',
          distanceMeters: 520,
          exceptionStatus: 'pending',
        },
      ],
      qrConfig: { configured: false, activeConfigId: null, legalEntityId: leId, rotatedAt: null },
      geofences: [
        {
          id: geoId,
          legalEntityId: leId,
          name: 'Văn phòng Quận 1',
          latitude: '10.776900',
          longitude: '106.700900',
          radiusMeters: 120,
          wifiBssid: 'aa:bb:cc:11:22:33',
          wifiSsid: 'Ludy-Q1-5G',
          enforcementMode: 'advisory',
          requireOnCheckout: false,
          enabled: true,
          updatedAt: `${month}-01T00:00:00.000Z`,
        },
      ],
    };
    cache.current.setQueryData(['me', 'get', {}], { orgs: [{ slug: 'demo-org', role: 'admin' }] });
    cache.current.setQueryData(['legalEntities', 'list', {}], [{ id: leId, name: 'Công ty TNHH Ludy', isDefault: true }]);
    cache.current.setQueryData(['hr', 'attendance', 'list', { month, anomaliesOnly: false }], adminWithGeofence);
    cache.current.setQueryData(['hr', 'payroll', 'employees', 'list', {}], []);
    cache.current.setQueryData(['hr', 'payroll', 'runs', 'list', { limit: 60 }], []);

    const adminHtml = wrap(<HrAttendancePage />, 'vi');
    expect(adminHtml).toContain('data-testid="hr-attendance-geofence-card"');
    expect(adminHtml).toContain(`data-testid="hr-attendance-geofence-item-${geoId}"`);
    expect(adminHtml).toContain(`data-testid="hr-attendance-geofence-toggle-${geoId}"`);
    expect(adminHtml).toContain(`data-testid="hr-attendance-approve-exc-${logId}"`);
    expect(adminHtml).toContain(`data-testid="hr-attendance-reject-exc-${logId}"`);

    // #5709: Multi-office per-card aria-labels include workplace name (VI/EN) and checkout re-open badges stay transparent.
    const geoId2 = '00000000-0000-7000-8000-000000000078';
    const reopenedSelf: HrSelfAttendanceListResult = {
      ...selfWithGeofence,
      logs: [
        {
          ...selfWithGeofence.logs[0]!,
          checkoutGeofenceStatus: 'out_of_zone',
          checkoutDistanceMeters: 1200,
          exceptionStatus: 'pending',
          exceptionDecidedAt: `${month}-24T04:00:00.000Z`,
        },
      ],
    };
    cache.current.setQueryData(['hr', 'self', 'attendance', 'list', { month }], reopenedSelf);
    const selfReopenedVi = wrap(<HrAttendanceCheckinCard enabled />, 'vi');
    expect(selfReopenedVi).toContain('Check-out ngoài vùng (1200m)');
    expect(selfReopenedVi).toContain('Mở lại khi check-out (đã duyệt check-in)');
    const selfReopenedEn = wrap(<HrAttendanceCheckinCard enabled />, 'en');
    expect(selfReopenedEn).toContain('Check-out out of zone (1200m)');
    expect(selfReopenedEn).toContain('Re-opened on check-out (check-in approved)');

    const adminMultiOffice: HrAttendanceListResult = {
      ...adminWithGeofence,
      logs: [
        {
          ...adminWithGeofence.logs[0]!,
          checkoutGeofenceStatus: 'out_of_zone',
          checkoutDistanceMeters: 1200,
          exceptionStatus: 'pending',
          exceptionDecidedAt: `${month}-24T04:00:00.000Z`,
        },
      ],
      geofences: [
        adminWithGeofence.geofences![0]!,
        {
          id: geoId2,
          legalEntityId: leId,
          name: 'Chi nhánh Thủ Đức',
          latitude: '10.849000',
          longitude: '106.771000',
          radiusMeters: 150,
          wifiBssid: null,
          wifiSsid: null,
          enforcementMode: 'strict',
          requireOnCheckout: true,
          enabled: false,
          updatedAt: `${month}-02T00:00:00.000Z`,
        },
      ],
    };
    cache.current.setQueryData(['hr', 'attendance', 'list', { month, anomaliesOnly: false }], adminMultiOffice);
    const adminMultiVi = wrap(<HrAttendancePage />, 'vi');
    expect(adminMultiVi).toContain('aria-label="Tắt vùng chấm công Văn phòng Quận 1"');
    expect(adminMultiVi).toContain('aria-label="Sửa vùng chấm công Văn phòng Quận 1"');
    expect(adminMultiVi).toContain('aria-label="Bật vùng chấm công Chi nhánh Thủ Đức"');
    expect(adminMultiVi).toContain('aria-label="Sửa vùng chấm công Chi nhánh Thủ Đức"');
    expect(adminMultiVi).toContain('Check-out ngoài vùng (1200m)');
    expect(adminMultiVi).toContain('Mở lại khi check-out (đã duyệt check-in)');

    const adminMultiEn = wrap(<HrAttendancePage />, 'en');
    expect(adminMultiEn).toContain('aria-label="Disable workplace geofence Văn phòng Quận 1"');
    expect(adminMultiEn).toContain('aria-label="Edit workplace geofence Văn phòng Quận 1"');
    expect(adminMultiEn).toContain('aria-label="Enable workplace geofence Chi nhánh Thủ Đức"');
    expect(adminMultiEn).toContain('aria-label="Edit workplace geofence Chi nhánh Thủ Đức"');
    expect(adminMultiEn).toContain('Check-out out of zone (1200m)');
    expect(adminMultiEn).toContain('Re-opened on check-out (check-in approved)');
  });

  it('renders Stage 11A org holiday calendar and annual 200h/300h overtime cap tracker inside /hr/attendance (#6513)', () => {
    const leId = '00000000-0000-7000-8000-000000000001';
    const empId = '00000000-0000-7000-8000-000000000010';
    const year = Number(month.slice(0, 4));
    const holidayData: HrOrgHolidayListResult = {
      year,
      legalEntityId: leId,
      overrides: [
        {
          id: '00000000-0000-7000-8000-000000000901',
          legalEntityId: leId,
          overrideDate: `${year}-11-18`,
          kind: 'holiday',
          label: 'Ngày thành lập công ty',
          note: null,
          updatedAt: `${month}-01T00:00:00.000Z`,
        },
      ],
      holidays: [
        {
          date: `${year}-01-01`,
          name: 'Tết Dương lịch',
          kind: 'holiday',
          source: 'statutory',
          overrideId: null,
          note: null,
        },
        {
          date: `${year}-11-18`,
          name: 'Ngày thành lập công ty',
          kind: 'holiday',
          source: 'org_holiday',
          overrideId: '00000000-0000-7000-8000-000000000901',
          note: null,
        },
      ],
    };
    const otSettings: HrOvertimeSettings = { requireL1: false, annualCapHours: 200 };
    const otYtd: HrOvertimeYtdSummaryResult = {
      year: String(year),
      legalEntityId: leId,
      annualCapHours: 200,
      nearCapThresholdHours: 160,
      nearCapCount: 1,
      exceededCount: 0,
      employees: [
        {
          employeeId: empId,
          employeeName: 'Nguyễn Thị Lan',
          legalEntityId: leId,
          departmentName: null,
          ytdApprovedHours: '170',
          ytdActiveHours: '180',
          percentOfCap: 90,
          nearAnnualCap: true,
          exceedsAnnualCap: false,
        },
      ],
    };

    cache.current.setQueryData(['hr', 'attendance', 'holidays', 'list', { year, legalEntityId: leId }], holidayData);
    cache.current.setQueryData(['hr', 'overtimeRequests', 'settings', 'get', {}], otSettings);
    cache.current.setQueryData(
      ['hr', 'overtimeRequests', 'ytdSummary', { year: String(year), legalEntityId: leId }],
      otYtd,
    );

    const calVi = wrap(<HrHolidayCalendarPanel legalEntityId={leId} year={year} />, 'vi');
    expect(calVi).toContain('data-testid="hr-attendance-holiday-calendar"');
    expect(calVi).toContain('Ngày thành lập công ty');
    expect(calVi).toContain('Tết Dương lịch');
    expect(calVi).toContain('data-testid="hr-holiday-delete-00000000-0000-7000-8000-000000000901"');

    const capVi = wrap(<HrAnnualOvertimeCapPanel legalEntityId={leId} year={year} />, 'vi');
    expect(capVi).toContain('data-testid="hr-attendance-ot-cap-card"');
    expect(capVi).toContain('Nguyễn Thị Lan');
    expect(capVi).toContain('180/200');
    expect(capVi).toContain('data-testid="hr-ot-ytd-near-badge"');

    const capEn = wrap(<HrAnnualOvertimeCapPanel legalEntityId={leId} year={year} />, 'en');
    expect(capEn.replaceAll('&gt;', '>')).toContain(enMessages.hrAttendance.annualOvertimeCap.statusNearCap);
    expect(viMessages.hrAttendance.holidayCalendar.title).toContain('Lịch nghỉ lễ');
  });

  it('disambiguates DST fall-back repeated-hour check-out on the same day in legacy resolveAdjustmentTimestamps (#12939)', () => {
    // 2026-11-01 in America/New_York falls back at 02:00 EDT -> 01:00 EST.
    // Check-in 01:50 EDT (05:50Z) -> check-out 01:10 EST (06:10Z, +20 min same day, NOT next day).
    const resolved = resolveAdjustmentTimestamps({
      editingRow: null,
      employeeId: '00000000-0000-7000-8000-000000000010',
      workDate: '2026-11-01',
      checkedInTime: '01:50',
      checkedOutTime: '01:10',
      timeZone: 'America/New_York',
    });
    expect(resolved.checkedInAt).toBe('2026-11-01T05:50:00.000Z');
    expect(resolved.checkedOutAt).toBe('2026-11-01T06:10:00.000Z');
  });
});
