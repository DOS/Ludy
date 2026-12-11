// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrSelfTimesheetListResult,
  HrTimesheetFreezeAiResult,
  HrTimesheetPeriodGetResult,
} from '@ludy/kernel-contract';
import {
  HrSelfTimesheetCard,
  readDeepLinkedTimesheetPeriodId,
  reconcileSelfTimesheetSelection,
  SELF_TIMESHEET_REFRESH_OPTIONS,
} from '../src/components/hr-self-timesheet-card.tsx';
import { HrTimesheetAiPanel } from '../src/components/hr-timesheet-ai-panel.tsx';
import {
  defaultDeadlineVnLocal,
  HrTimesheetFreezePanel,
  isoToVnLocalDateTime,
  resolveForceLockPromptPeriodId,
  resolvePublishDeadlinePayload,
  vnLocalDateTimeToIso,
} from '../src/components/hr-timesheet-freeze-panel.tsx';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { KERNEL_ERROR_CODES } from '../src/lib/kernel-errors.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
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

const LE_ID = '00000000-0000-7000-8000-000000000001';
const PERIOD_PUBLISHED_ID = '00000000-0000-7000-8000-000000000101';
const PERIOD_LOCKED_ID = '00000000-0000-7000-8000-000000000102';
const EMP_A_ID = '00000000-0000-7000-8000-000000000201';
const EMP_B_ID = '00000000-0000-7000-8000-000000000202';
const CONF_A_ID = '00000000-0000-7000-8000-000000000301';
const CONF_B_ID = '00000000-0000-7000-8000-000000000302';
const CORR_ID = '00000000-0000-7000-8000-000000000401';
const DEPT_ID = '00000000-0000-7000-8000-000000000501';

describe('HR Stage 19 S19-2 Timesheet Sign-off & Dispute UI (#8006)', () => {
  beforeEach(() => {
    cache.current.clear();
  });

  it('maintains vi/en parity, command descriptions, and error codes with zero em/en dashes', () => {
    expect(viMessages.hrAttendance.timesheetFreezeTab).toBeTruthy();
    expect(enMessages.hrAttendance.timesheetFreezeTab).toBeTruthy();
    expect(Object.keys(viMessages.hrAttendance.timesheetFreeze).sort()).toEqual(
      Object.keys(enMessages.hrAttendance.timesheetFreeze).sort(),
    );
    expect(Object.keys(viMessages.hrAttendance.timesheetFreeze.periodStatuses).sort()).toEqual(
      Object.keys(enMessages.hrAttendance.timesheetFreeze.periodStatuses).sort(),
    );
    expect(Object.keys(viMessages.hrAttendance.timesheetFreeze.confirmationStatuses).sort()).toEqual(
      Object.keys(enMessages.hrAttendance.timesheetFreeze.confirmationStatuses).sort(),
    );
    expect(Object.keys(viMessages.hrAttendance.timesheetFreeze.counts).sort()).toEqual(
      Object.keys(enMessages.hrAttendance.timesheetFreeze.counts).sort(),
    );
    expect(Object.keys(viMessages.hrAttendance.timesheetFreeze.freezeAi).sort()).toEqual(
      Object.keys(enMessages.hrAttendance.timesheetFreeze.freezeAi).sort(),
    );
    expect(Object.keys(viMessages.hrAttendance.timesheetFreeze.freezeAi.status).sort()).toEqual(
      Object.keys(enMessages.hrAttendance.timesheetFreeze.freezeAi.status).sort(),
    );
    expect(Object.keys(viMessages.hrAttendance.timesheetFreeze.freezeAi.fallbackCta).sort()).toEqual(
      Object.keys(enMessages.hrAttendance.timesheetFreeze.freezeAi.fallbackCta).sort(),
    );
    expect(Object.keys(viMessages.hrAttendance.timesheetFreeze.freezeAi.counts).sort()).toEqual(
      Object.keys(enMessages.hrAttendance.timesheetFreeze.freezeAi.counts).sort(),
    );
    expect(viMessages.aiMeter.features.hr_timesheet_freeze_check).toBeTruthy();
    expect(enMessages.aiMeter.features.hr_timesheet_freeze_check).toBeTruthy();
    expect(viMessages.commands.hr.timesheet_period.ai_source).toBeTruthy();
    expect(enMessages.commands.hr.timesheet_period.ai_source).toBeTruthy();
    expect(viMessages.commands.hr.timesheet_period.ai_audit).toBeTruthy();
    expect(enMessages.commands.hr.timesheet_period.ai_audit).toBeTruthy();
    expect(Object.keys(viMessages.hrMy.timesheet).sort()).toEqual(
      Object.keys(enMessages.hrMy.timesheet).sort(),
    );
    expect(Object.keys(viMessages.hrMy.timesheet.metrics).sort()).toEqual(
      Object.keys(enMessages.hrMy.timesheet.metrics).sort(),
    );
    expect(Object.keys(viMessages.commands.hr.self.timesheet).sort()).toEqual(
      Object.keys(enMessages.commands.hr.self.timesheet).sort(),
    );
    expect(Object.keys(viMessages.commands.hr.timesheet_period).sort()).toEqual(
      Object.keys(enMessages.commands.hr.timesheet_period).sort(),
    );
    expect(Object.keys(viMessages.commands.hr.timesheet_confirmation).sort()).toEqual(
      Object.keys(enMessages.commands.hr.timesheet_confirmation).sort(),
    );

    const stage19Errors = [
      'HR_TIMESHEET_PERIOD_NOT_FOUND',
      'HR_TIMESHEET_CONFIRMATION_NOT_FOUND',
      'HR_TIMESHEET_PERIOD_LOCKED',
      'HR_TIMESHEET_PERIOD_INVALID_STATE',
      'HR_TIMESHEET_LOCK_BLOCKED',
      'HR_TIMESHEET_LOCK_NOTE_REQUIRED',
      'HR_TIMESHEET_PERIOD_NOT_LOCKED',
      'HR_TIMESHEET_PAYROLL_FINALIZED',
      'HR_TIMESHEET_PERIOD_NOT_PUBLISHED',
      'HR_TIMESHEET_NOT_DISPUTED',
      'HR_TIMESHEET_EMPLOYEE_INACTIVE',
      'HR_TIMESHEET_DISPUTE_PENDING_RESOLUTION',
      'HR_TIMESHEET_ALREADY_CONFIRMED',
      'HR_TIMESHEET_ALREADY_DISPUTED',
      'HR_TIMESHEET_CORRECTION_NOT_FOUND',
      'HR_TIMESHEET_SNAPSHOT_STALE',
      'HR_TIMESHEET_DISPUTE_STALE',
    ] as const;

    for (const code of stage19Errors) {
      expect(KERNEL_ERROR_CODES).toContain(code);
      expect(viMessages.kernelErrors.codes[code]).toBeTruthy();
      expect(enMessages.kernelErrors.codes[code]).toBeTruthy();
    }

    const serialized = JSON.stringify([
      viMessages.hrAttendance.timesheetFreeze,
      enMessages.hrAttendance.timesheetFreeze,
      viMessages.hrMy.timesheet,
      enMessages.hrMy.timesheet,
      viMessages.commands.hr.self.timesheet,
      enMessages.commands.hr.self.timesheet,
    ]);
    expect(serialized).not.toMatch(/[\u2014\u2013]/);
  });

  it('renders manager freeze panel for admin and L1 manager with 44px touch targets', () => {
    const month = '2026-08';
    const publishedPeriodGet: HrTimesheetPeriodGetResult = {
      legalEntityId: LE_ID,
      month,
      period: {
        id: PERIOD_PUBLISHED_ID,
        legalEntityId: LE_ID,
        month,
        status: 'published',
        deadlineAt: '2026-09-02T10:00:00.000Z',
        publishedAt: '2026-09-01T02:00:00.000Z',
        publishedBy: EMP_A_ID,
        lockedAt: null,
        lockedBy: null,
        lockNote: null,
        reopenedAt: null,
        reopenedBy: null,
        reopenReason: null,
        createdAt: '2026-09-01T02:00:00.000Z',
        updatedAt: '2026-09-01T02:00:00.000Z',
      },
      counts: { total: 2, pending: 0, confirmed: 1, disputed: 1, resolved: 0 },
      rows: [
        {
          id: CONF_A_ID,
          legalEntityId: LE_ID,
          periodId: PERIOD_PUBLISHED_ID,
          employeeId: EMP_A_ID,
          employeeName: 'Nguyễn Văn An',
          departmentId: DEPT_ID,
          departmentName: 'Vận hành',
          standardDays: '22.00',
          workedDays: '21.00',
          workedHours: '168.00',
          paidLeaveDays: '1.00',
          unpaidDays: '0.00',
          otWeekdayHours: '4.00',
          otWeekendHours: '0.00',
          otHolidayHours: '0.00',
          nightHours: '2.00',
          lateCount: 1,
          earlyLeaveCount: 0,
          missingCheckoutCount: 0,
          status: 'disputed',
          confirmedAt: null,
          confirmedBy: null,
          disputedAt: '2026-09-01T04:00:00.000Z',
          disputeReason: 'Thiếu 2 giờ OT ngày 15/08',
          correctionId: CORR_ID,
          resolvedAt: '2026-09-01T03:00:00.000Z',
          resolvedBy: EMP_B_ID,
          resolutionNote: 'Ghi chú xử lý cũ đã lỗi thời',
          snapshotAt: '2026-09-01T02:00:00.000Z',
          updatedAt: '2026-09-01T04:00:00.000Z',
        },
        {
          id: CONF_B_ID,
          legalEntityId: LE_ID,
          periodId: PERIOD_PUBLISHED_ID,
          employeeId: EMP_B_ID,
          employeeName: 'Trần Thị Bình',
          departmentId: DEPT_ID,
          departmentName: 'Vận hành',
          standardDays: '22.00',
          workedDays: '22.00',
          workedHours: '176.00',
          paidLeaveDays: '0.00',
          unpaidDays: '0.00',
          otWeekdayHours: '0.00',
          otWeekendHours: '0.00',
          otHolidayHours: '0.00',
          nightHours: '0.00',
          lateCount: 0,
          earlyLeaveCount: 0,
          missingCheckoutCount: 0,
          status: 'confirmed',
          confirmedAt: '2026-09-01T05:00:00.000Z',
          confirmedBy: EMP_B_ID,
          disputedAt: null,
          disputeReason: null,
          correctionId: null,
          resolvedAt: null,
          resolvedBy: null,
          resolutionNote: null,
          snapshotAt: '2026-09-01T02:00:00.000Z',
          updatedAt: '2026-09-01T05:00:00.000Z',
        },
      ],
    };

    cache.current.setQueryData(['hr', 'timesheetPeriod', 'get', { legalEntityId: LE_ID, month }], publishedPeriodGet);

    const adminVi = wrap(<HrTimesheetFreezePanel legalEntityId={LE_ID} month={month} isAdmin={true} />, 'vi');
    expect(adminVi).toContain('data-testid="hr-timesheet-freeze-panel"');
    expect(adminVi).toContain('data-testid="hr-timesheet-ai-panel"');
    expect(adminVi).toContain('data-testid="hr-timesheet-ai-btn"');
    expect(adminVi).toContain('data-testid="hr-timesheet-admin-actions"');
    expect(adminVi).toContain('data-testid="hr-timesheet-publish-btn"');
    expect(adminVi).toContain('data-testid="hr-timesheet-lock-btn"');
    expect(adminVi).toContain(`data-testid="hr-timesheet-resolve-open-${CONF_A_ID}"`);
    expect(adminVi).not.toContain(`data-testid="hr-timesheet-resolve-open-${CONF_B_ID}"`);
    expect(adminVi).toContain('Thiếu 2 giờ OT ngày 15/08');
    expect(adminVi).not.toContain('Ghi chú xử lý cũ đã lỗi thời');
    expect(adminVi).toContain('max-md:min-h-11');
    expect(adminVi).toContain('tabular-nums');
    expect(adminVi).toContain('value="2026-09-02T17:00"');

    const adminEn = wrap(<HrTimesheetFreezePanel legalEntityId={LE_ID} month={month} isAdmin={true} />, 'en');
    expect(adminEn).toContain('Monthly timesheet sign-off');
    expect(adminEn).toContain('Open for sign-off');
    expect(adminEn).toContain('Resolve dispute');

    // L1 non-admin manager sees dispute resolution button, NOT publish/lock/reopen controls.
    const l1Vi = wrap(<HrTimesheetFreezePanel legalEntityId={LE_ID} month={month} isAdmin={false} />, 'vi');
    expect(l1Vi).not.toContain('data-testid="hr-timesheet-admin-actions"');
    expect(l1Vi).not.toContain('data-testid="hr-timesheet-publish-btn"');
    expect(l1Vi).not.toContain('data-testid="hr-timesheet-lock-btn"');
    expect(l1Vi).toContain(`data-testid="hr-timesheet-resolve-open-${CONF_A_ID}"`);

    // Locked period shows reopen button for admin.
    cache.current.setQueryData(['hr', 'timesheetPeriod', 'get', { legalEntityId: LE_ID, month }], {
      ...publishedPeriodGet,
      period: {
        ...publishedPeriodGet.period!,
        status: 'locked',
        lockedAt: '2026-09-03T02:00:00.000Z',
        lockNote: 'Đã chốt phục vụ tính lương',
      },
    });
    const lockedAdminVi = wrap(<HrTimesheetFreezePanel legalEntityId={LE_ID} month={month} isAdmin={true} />, 'vi');
    expect(lockedAdminVi).toContain('data-testid="hr-timesheet-reopen-open"');
    expect(lockedAdminVi).toContain('Đã chốt phục vụ tính lương');
    expect(lockedAdminVi).not.toContain(`data-testid="hr-timesheet-resolve-open-${CONF_A_ID}"`);
  });

  it('renders self-service timesheet card with deep-link selection, metrics breakdown, and locked gating', () => {
    const listData: HrSelfTimesheetListResult = {
      employeeId: EMP_A_ID,
      items: [
        {
          period: {
            id: PERIOD_LOCKED_ID,
            legalEntityId: LE_ID,
            month: '2026-09',
            status: 'locked',
            deadlineAt: '2026-10-02T10:00:00.000Z',
            publishedAt: '2026-10-01T02:00:00.000Z',
            publishedBy: EMP_B_ID,
            lockedAt: '2026-10-03T02:00:00.000Z',
            lockedBy: EMP_B_ID,
            lockNote: null,
            reopenedAt: null,
            reopenedBy: null,
            reopenReason: null,
            createdAt: '2026-10-01T02:00:00.000Z',
            updatedAt: '2026-10-03T02:00:00.000Z',
          },
          confirmation: {
            id: CONF_B_ID,
            legalEntityId: LE_ID,
            periodId: PERIOD_LOCKED_ID,
            employeeId: EMP_A_ID,
            employeeName: 'Nguyễn Văn An',
            departmentId: DEPT_ID,
            departmentName: 'Vận hành',
            standardDays: '21.00',
            workedDays: '21.00',
            workedHours: '168.00',
            paidLeaveDays: '0.00',
            unpaidDays: '0.00',
            otWeekdayHours: '0.00',
            otWeekendHours: '0.00',
            otHolidayHours: '0.00',
            nightHours: '0.00',
            lateCount: 0,
            earlyLeaveCount: 0,
            missingCheckoutCount: 0,
            status: 'confirmed',
            confirmedAt: '2026-10-01T08:00:00.000Z',
            confirmedBy: EMP_A_ID,
            disputedAt: null,
            disputeReason: null,
            correctionId: null,
            resolvedAt: null,
            resolvedBy: null,
            resolutionNote: null,
            snapshotAt: '2026-10-01T02:00:00.000Z',
            updatedAt: '2026-10-01T08:00:00.000Z',
          },
        },
        {
          period: {
            id: PERIOD_PUBLISHED_ID,
            legalEntityId: LE_ID,
            month: '2026-08',
            status: 'published',
            deadlineAt: new Date(Date.now() + 12 * 3_600_000).toISOString(),
            publishedAt: '2026-09-01T02:00:00.000Z',
            publishedBy: EMP_B_ID,
            lockedAt: null,
            lockedBy: null,
            lockNote: null,
            reopenedAt: null,
            reopenedBy: null,
            reopenReason: null,
            createdAt: '2026-09-01T02:00:00.000Z',
            updatedAt: '2026-09-01T02:00:00.000Z',
          },
          confirmation: {
            id: CONF_A_ID,
            legalEntityId: LE_ID,
            periodId: PERIOD_PUBLISHED_ID,
            employeeId: EMP_A_ID,
            employeeName: 'Nguyễn Văn An',
            departmentId: DEPT_ID,
            departmentName: 'Vận hành',
            standardDays: '22.00',
            workedDays: '20.50',
            workedHours: '164.00',
            paidLeaveDays: '1.50',
            unpaidDays: '0.00',
            otWeekdayHours: '3.50',
            otWeekendHours: '2.00',
            otHolidayHours: '0.00',
            nightHours: '1.00',
            lateCount: 1,
            earlyLeaveCount: 0,
            missingCheckoutCount: 0,
            status: 'resolved',
            confirmedAt: null,
            confirmedBy: null,
            disputedAt: '2026-09-01T04:00:00.000Z',
            disputeReason: 'Cập nhật lại 1.5 ngày phép năm',
            correctionId: CORR_ID,
            resolvedAt: '2026-09-01T07:00:00.000Z',
            resolvedBy: EMP_B_ID,
            resolutionNote: 'Đã bổ sung 1.5 ngày phép năm vào bảng công',
            snapshotAt: '2026-09-01T07:00:00.000Z',
            updatedAt: '2026-09-01T07:00:00.000Z',
          },
        },
      ],
    };

    cache.current.setQueryData(['hr', 'self', 'timesheet', 'list', { limit: 12 }], listData);

    // Deep-linked to PERIOD_PUBLISHED_ID: auto-selects 2026-08 even though 2026-09 is first in list.
    const deepLinkedVi = wrap(
      <HrSelfTimesheetCard enabled={true} initialPeriodId={PERIOD_PUBLISHED_ID} />,
      'vi',
    );
    expect(deepLinkedVi).toContain('data-deeplink-matched="true"');
    expect(deepLinkedVi).toContain('2026-08');
    expect(deepLinkedVi).toContain('20.50 ngày');
    expect(deepLinkedVi).toContain('164.00 giờ');
    expect(deepLinkedVi).toContain('Đã bổ sung 1.5 ngày phép năm vào bảng công');
    expect(deepLinkedVi).toContain('data-testid="hr-my-timesheet-confirm"');
    expect(deepLinkedVi).toContain('data-testid="hr-my-timesheet-dispute-open"');
    expect(deepLinkedVi).toContain('max-md:min-h-11');
    expect(deepLinkedVi).toContain('tabular-nums');

    const deepLinkedEn = wrap(
      <HrSelfTimesheetCard enabled={true} initialPeriodId={PERIOD_PUBLISHED_ID} />,
      'en',
    );
    expect(deepLinkedEn).toContain('Monthly timesheet sign-off');
    expect(deepLinkedEn).toContain('Confirm timesheet');
    expect(deepLinkedEn).toContain('Report discrepancy');

    // Locked period selected: hides confirm & dispute buttons and shows locked hint.
    const lockedSelfVi = wrap(
      <HrSelfTimesheetCard enabled={true} initialPeriodId={PERIOD_LOCKED_ID} />,
      'vi',
    );
    expect(lockedSelfVi).toContain('2026-09');
    expect(lockedSelfVi).not.toContain('data-testid="hr-my-timesheet-confirm"');
    expect(lockedSelfVi).not.toContain('data-testid="hr-my-timesheet-dispute-open"');
    expect(lockedSelfVi).toContain('Kỳ bảng công tháng này đã được khóa để phục vụ tính lương.');

    // Re-disputed confirmation with immutable prior resolution metadata hides stale resolution text in UI.
    cache.current.setQueryData(['hr', 'self', 'timesheet', 'list', { limit: 12 }], {
      ...listData,
      items: [
        listData.items[0]!,
        {
          ...listData.items[1]!,
          confirmation: {
            ...listData.items[1]!.confirmation,
            status: 'disputed',
          },
        },
      ],
    });
    const redisputedSelfVi = wrap(
      <HrSelfTimesheetCard enabled={true} initialPeriodId={PERIOD_PUBLISHED_ID} />,
      'vi',
    );
    expect(redisputedSelfVi).not.toContain('data-testid="hr-my-timesheet-resolved-at"');
    expect(redisputedSelfVi).not.toContain('Đã bổ sung 1.5 ngày phép năm vào bảng công');

    // Deep-link UUID validation rejects malformed query params and allows manual switch without snapping back.
    const origWindow = globalThis.window;
    try {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { location: { search: '?timesheetPeriodId=not-a-uuid' } },
      });
      expect(readDeepLinkedTimesheetPeriodId()).toBeNull();

      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { location: { search: `?timesheetPeriodId=${PERIOD_PUBLISHED_ID}` } },
      });
      expect(readDeepLinkedTimesheetPeriodId()).toBe(PERIOD_PUBLISHED_ID);
    } finally {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: origWindow,
      });
    }

    const initialStep = reconcileSelfTimesheetSelection({
      items: listData.items,
      deepLinkedPeriodId: PERIOD_PUBLISHED_ID,
      deepLinkedApplied: null,
      currentSelectedPeriodId: '',
    });
    expect(initialStep).toEqual({
      nextSelectedPeriodId: PERIOD_PUBLISHED_ID,
      nextDeepLinkedApplied: PERIOD_PUBLISHED_ID,
    });

    const manualSwitchStep = reconcileSelfTimesheetSelection({
      items: listData.items,
      deepLinkedPeriodId: PERIOD_PUBLISHED_ID,
      deepLinkedApplied: initialStep.nextDeepLinkedApplied,
      currentSelectedPeriodId: PERIOD_LOCKED_ID,
    });
    expect(manualSwitchStep).toEqual({
      nextSelectedPeriodId: PERIOD_LOCKED_ID,
      nextDeepLinkedApplied: PERIOD_PUBLISHED_ID,
    });

    // Default VN (+07:00) deadline equals now + 48h UTC and parses optional seconds cleanly.
    expect(vnLocalDateTimeToIso(defaultDeadlineVnLocal(Date.parse('2026-09-01T00:00:00Z')))).toBe(
      '2026-09-03T00:00:00.000Z',
    );
    expect(vnLocalDateTimeToIso('2026-09-03T07:00:30')).toBe('2026-09-03T00:00:30.000Z');
  });

  it('renders HrTimesheetAiPanel across AI-on, AI-off, and budget-exhausted states in VI and EN with E1..En mapping and 44px targets', () => {
    const baseResult: HrTimesheetFreezeAiResult = {
      status: 'off',
      usedAi: false,
      tainted: true,
      legalEntityId: LE_ID,
      month: '2026-12',
      periodStatus: 'published',
      summary:
        'Tháng 2026-12 (đang mở xác nhận): 2 nhân sự (1 đã xác nhận, 0 đã xử lý, 0 chờ xác nhận, 1 đang phản hồi), 1 người thiếu giờ ra, 1 đơn giải trình chờ duyệt.',
      highlights: ['E1: đang phản hồi sai lệch công (20.00/22.00 ngày, có kèm đơn giải trình).'],
      nextActions: ['Kiểm tra và xử lý 1 phản hồi sai lệch bảng công đang chờ.'],
      deterministicSummary:
        'Tháng 2026-12 (đang mở xác nhận): 2 nhân sự (1 đã xác nhận, 0 đã xử lý, 0 chờ xác nhận, 1 đang phản hồi).',
      counts: {
        month: '2026-12',
        periodStatus: 'published',
        deadlinePassed: false,
        totalEmployees: 2,
        totalMatchingEmployees: 2,
        truncated: false,
        pendingCount: 0,
        confirmedCount: 1,
        disputedCount: 1,
        resolvedCount: 0,
        missingCheckoutEmployees: 1,
        pendingCorrectionsCount: 1,
        highLateOrEarlyCount: 0,
        highOtCount: 0,
        zeroWorkedDaysCount: 0,
        lockReady: false,
      },
      employees: [
        {
          alias: 'E1',
          employeeId: EMP_A_ID,
          displayName: 'Nguyễn Văn An',
          departmentName: 'Vận hành',
          confirmationStatus: 'disputed',
          standardDays: '22.00',
          workedDays: '20.00',
          workedHours: '160.00',
          paidLeaveDays: '1.00',
          unpaidDays: '1.00',
          otWeekdayHours: '4.00',
          otWeekendHours: '0.00',
          otHolidayHours: '0.00',
          nightHours: '0.00',
          lateCount: 1,
          earlyLeaveCount: 0,
          missingCheckoutCount: 1,
          hasLinkedCorrection: true,
          hasDisputeReason: true,
          hasResolutionNote: false,
        },
        {
          alias: 'E2',
          employeeId: EMP_B_ID,
          displayName: 'Trần Thị Bình',
          departmentName: 'Vận hành',
          confirmationStatus: 'confirmed',
          standardDays: '22.00',
          workedDays: '22.00',
          workedHours: '176.00',
          paidLeaveDays: '0.00',
          unpaidDays: '0.00',
          otWeekdayHours: '0.00',
          otWeekendHours: '0.00',
          otHolidayHours: '0.00',
          nightHours: '0.00',
          lateCount: 0,
          earlyLeaveCount: 0,
          missingCheckoutCount: 0,
          hasLinkedCorrection: false,
          hasDisputeReason: false,
          hasResolutionNote: false,
        },
      ],
      totalCount: 2,
      truncated: false,
      promptTruncated: false,
    };

    const offVi = wrap(
      <HrTimesheetAiPanel legalEntityId={LE_ID} month="2026-12" initialResultOverride={baseResult} />,
      'vi',
    ).replaceAll('&amp;', '&');
    expect(offVi).toContain('data-testid="hr-timesheet-ai-panel"');
    expect(offVi).toContain('data-testid="hr-timesheet-ai-btn"');
    expect(offVi).toContain('data-testid="hr-timesheet-ai-status"');
    expect(offVi).toContain('data-testid="hr-timesheet-ai-fallback-note"');
    expect(offVi).toContain(viMessages.hrAttendance.timesheetFreeze.freezeAi.status.off);
    expect(offVi).toContain(viMessages.hrAttendance.timesheetFreeze.freezeAi.fallbackCta.off);
    expect(offVi).toContain('E1: Nguyễn Văn An');
    expect(offVi).toContain('E2: Trần Thị Bình');
    expect(offVi).toContain('max-md:min-h-11');
    expect(offVi).toContain(viMessages.hrAttendance.timesheetFreeze.freezeAi.advisoryNote);
    expect(offVi).not.toMatch(/[\u2014\u2013]/);

    const budgetEn = wrap(
      <HrTimesheetAiPanel
        legalEntityId={LE_ID}
        month="2026-12"
        initialResultOverride={{ ...baseResult, status: 'budget' }}
      />,
      'en',
    ).replaceAll('&amp;', '&');
    expect(budgetEn).toContain(enMessages.hrAttendance.timesheetFreeze.freezeAi.status.budget);
    expect(budgetEn).toContain(enMessages.hrAttendance.timesheetFreeze.freezeAi.fallbackCta.budget);
    expect(budgetEn).not.toMatch(/[\u2014\u2013]/);

    const usedEn = wrap(
      <HrTimesheetAiPanel
        legalEntityId={LE_ID}
        month="2026-12"
        initialResultOverride={{
          ...baseResult,
          status: 'used',
          usedAi: true,
          truncated: true,
          promptTruncated: true,
          totalCount: 250,
          counts: { ...baseResult.counts, totalMatchingEmployees: 250, truncated: true },
        }}
      />,
      'en',
    ).replaceAll('&amp;', '&');
    expect(usedEn).toContain(enMessages.hrAttendance.timesheetFreeze.freezeAi.status.used);
    expect(usedEn).not.toContain('data-testid="hr-timesheet-ai-fallback-note"');
    expect(usedEn).toContain('data-testid="hr-timesheet-ai-truncated"');
    expect(usedEn).toContain('data-testid="hr-timesheet-ai-prompt-truncated"');
    expect(usedEn).toContain(enMessages.hrAttendance.timesheetFreeze.freezeAi.advisoryNote);
  });

  it('handles deadline hydration/preservation, scoped force-lock prompt, and self-card refresh options (#8112)', () => {
    expect(isoToVnLocalDateTime('2026-09-02T10:00:00.000Z')).toBe('2026-09-02T17:00');
    expect(isoToVnLocalDateTime(null)).toBe('');
    expect(isoToVnLocalDateTime(undefined)).toBe('');
    expect(isoToVnLocalDateTime('not-a-date')).toBe('');
    expect(vnLocalDateTimeToIso(isoToVnLocalDateTime('2026-09-02T10:00:00.000Z'))).toBe(
      '2026-09-02T10:00:00.000Z',
    );

    expect(
      resolvePublishDeadlinePayload({
        isExistingPeriod: true,
        deadlineDirty: false,
        deadlineLocal: '2026-09-02T17:00',
      }),
    ).toEqual({});
    expect(
      resolvePublishDeadlinePayload({
        isExistingPeriod: true,
        deadlineDirty: true,
        deadlineLocal: '   ',
      }),
    ).toEqual({ deadlineAt: null });
    expect(
      resolvePublishDeadlinePayload({
        isExistingPeriod: true,
        deadlineDirty: true,
        deadlineLocal: '2026-09-05T17:00',
      }),
    ).toEqual({ deadlineAt: '2026-09-05T10:00:00.000Z' });
    expect(
      resolvePublishDeadlinePayload({
        isExistingPeriod: false,
        deadlineDirty: false,
        deadlineLocal: '2026-09-03T07:00',
      }),
    ).toEqual({ deadlineAt: '2026-09-03T00:00:00.000Z' });
    expect(
      resolvePublishDeadlinePayload({
        isExistingPeriod: false,
        deadlineDirty: true,
        deadlineLocal: '',
      }),
    ).toEqual({ deadlineAt: null });

    expect(
      resolveForceLockPromptPeriodId({
        error: { code: 'HR_TIMESHEET_LOCK_BLOCKED' },
        requestedPeriodId: PERIOD_PUBLISHED_ID,
        activePeriodId: PERIOD_PUBLISHED_ID,
      }),
    ).toBe(PERIOD_PUBLISHED_ID);
    expect(
      resolveForceLockPromptPeriodId({
        error: { code: 'HR_TIMESHEET_LOCK_BLOCKED' },
        requestedPeriodId: PERIOD_PUBLISHED_ID,
        activePeriodId: PERIOD_LOCKED_ID,
      }),
    ).toBeNull();
    expect(
      resolveForceLockPromptPeriodId({
        error: { code: 'HR_TIMESHEET_LOCK_BLOCKED' },
        requestedPeriodId: PERIOD_PUBLISHED_ID,
        activePeriodId: null,
      }),
    ).toBeNull();
    expect(
      resolveForceLockPromptPeriodId({
        error: { code: 'HR_TIMESHEET_PERIOD_INVALID_STATE' },
        requestedPeriodId: PERIOD_PUBLISHED_ID,
        activePeriodId: PERIOD_PUBLISHED_ID,
      }),
    ).toBeNull();

    expect(SELF_TIMESHEET_REFRESH_OPTIONS.refetchOnWindowFocus).toBe(true);
    expect(SELF_TIMESHEET_REFRESH_OPTIONS.refetchOnReconnect).toBe(true);
    expect(SELF_TIMESHEET_REFRESH_OPTIONS.refetchInterval).toBeGreaterThan(0);
  });
});
