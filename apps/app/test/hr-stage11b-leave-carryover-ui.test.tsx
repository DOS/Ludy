// SPDX-License-Identifier: AGPL-3.0-only
// SSR UI & i18n parity tests for HR Stage 11B (#6514, S11-2):
// Leave carry-over batch panel on /hr/attendance and offboarding unused-leave settlement on /hr/employees.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HrLeaveCarryoverListResult, HrOffboardingChecklistView } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr'] }),
}));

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
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      hr: {
        payroll: {
          leave: {
            carryover: {
              preview: vi.fn(),
              commit: vi.fn(),
              expire: vi.fn(),
              settle: vi.fn(),
              settleOffboarding: vi.fn(),
              cancel: vi.fn(),
            },
          },
        },
        offboarding: {
          bootstrap: vi.fn(),
          addTask: vi.fn(),
          updateTask: vi.fn(),
          revokeAccess: vi.fn(),
          completeTermination: vi.fn(),
          pdf: vi.fn(),
        },
      },
    },
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const { HrLeaveCarryoverPanel } = await import('../src/components/hr-leave-carryover-panel.tsx');
const { HrOffboardingPanel } = await import('../src/components/hr-stage8d-panels.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function wrap(ui: React.ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('HR Stage 11B Leave Carry-Over & Settlement UI (#6514)', () => {
  beforeEach(() => {
    cache.current.clear();
  });

  it('has complete vi/en translations without em dashes', () => {
    for (const msg of [viMessages, en]) {
      expect(msg.hrAttendance.carryover.title).toBeTruthy();
      expect(msg.hrAttendance.carryover.previewBtn).toBeTruthy();
      expect(msg.hrAttendance.carryover.commitBtn).toBeTruthy();
      expect(msg.hrAttendance.carryover.expireBtn).toBeTruthy();
      expect(msg.hrStage8d.offboarding.settleLeaveBtn).toBeTruthy();
      expect(msg.hrTeam.absences.carryoverLiability).toBeTruthy();
      expect(msg.commands.hr.payroll.leave.carryover.preview).toBeTruthy();
      expect(msg.commands.hr.payroll.leave.carryover.commit).toBeTruthy();
      expect(msg.commands.hr.payroll.leave.carryover.expire).toBeTruthy();
      expect(msg.commands.hr.payroll.leave.carryover.settle).toBeTruthy();
      expect(msg.commands.hr.payroll.leave.carryover.settle_offboarding).toBeTruthy();
      expect(msg.commands.hr.payroll.leave.carryover.cancel).toBeTruthy();
      expect(msg.commands.hr.payroll.leave.carryover.list).toBeTruthy();
    }
    const serialized = JSON.stringify({
      viCo: viMessages.hrAttendance.carryover,
      enCo: en.hrAttendance.carryover,
    });
    expect(serialized).not.toMatch(/[\u2013\u2014]/);
  });

  it('renders HrLeaveCarryoverPanel with 44px mobile targets, labelled inputs, and seeded carry-over rows', () => {
    const todayYear = Number(new Date().toISOString().slice(0, 4));
    const fromYear = todayYear - 1;
    const toYear = todayYear;
    const seeded: HrLeaveCarryoverListResult = {
      items: [
        {
          id: '00000000-0000-7000-8000-000000000501',
          legalEntityId: '00000000-0000-7000-8000-000000000001',
          employeeId: '00000000-0000-7000-8000-000000000101',
          employeeName: 'Nguyễn Thị Mai',
          departmentName: 'Kế toán',
          fromYear,
          toYear,
          unusedDays: '8',
          carriedDays: '5',
          usedCarriedDays: '2',
          remainingCarriedDays: '3',
          expiresOn: `${toYear}-03-31`,
          payoutDays: '3',
          payoutAmount: '3000000',
          maxCarryoverDays: '5',
          annualDaysDefault: '12',
          status: 'committed',
          payrollAdjustmentId: null,
          adjustmentMonth: null,
          committedBy: '00000000-0000-7000-8000-000000000099',
          committedAt: `${toYear}-01-02T00:00:00.000Z`,
          createdAt: `${toYear}-01-01T00:00:00.000Z`,
          updatedAt: `${toYear}-01-02T00:00:00.000Z`,
        },
      ],
      summary: {
        totalEntries: 1,
        previewCount: 0,
        committedCount: 1,
        expiredCount: 0,
        settledCount: 0,
        expiringSoonCount: 1,
        totalUnusedDays: '8',
        totalCarriedDays: '5',
        totalUsedCarriedDays: '2',
        totalRemainingCarriedDays: '3',
        totalPayoutDays: '3',
        totalPayoutAmount: '3000000',
      },
    };
    cache.current.setQueryData(
      [
        'hr',
        'payroll',
        'leave',
        'carryover',
        'list',
        { fromYear, toYear, limit: 100 },
      ],
      seeded,
    );

    const html = wrap(<HrLeaveCarryoverPanel />, 'vi');
    expect(html).toContain('hr-leave-carryover-panel');
    expect(html).toContain('max-md:min-h-11');
    expect(html).toContain('Nguyễn Thị Mai');
    expect(html).toContain('hr-carryover-settle-btn');
    expect(html).toContain('hr-carryover-from-year');
  });

  it('renders Stage 11B offboarding unused-leave payout settlement controls when unused leave > 0', () => {
    const empId = '00000000-0000-7000-8000-000000000101';
    const checklist: HrOffboardingChecklistView = {
      employeeId: empId,
      legalEntityId: '00000000-0000-7000-8000-000000000001',
      displayName: 'Nguyễn Minh Khôi',
      jobTitle: 'Kỹ sư Phần mềm',
      departmentName: 'Kỹ thuật',
      employeeStatus: 'active',
      endedOn: null,
      linkedUserId: null,
      linkedMemberName: null,
      unreturnedAssetsCount: 0,
      assets: [],
      tasks: [],
      pendingTasksCount: 0,
      completedOrWaivedCount: 0,
      settlement: {
        asOfDate: '2027-06-30',
        hireDate: '2025-01-01',
        unusedLeaveDays: '5',
        dailyBaseWage: '1000000',
        estimatedLeavePayoutAmount: '5000000',
        severanceEligible: false,
        severanceReason: 'less_than_12_months',
        severanceAmount: '0',
        totalEstimatedSettlementAmount: '5000000',
      },
      preExitReadiness: {
        unreturnedAssetsCount: 0,
        pendingLeaveRequestsCount: 0,
        pendingAttendanceCorrectionsCount: 0,
        unconfirmedTimesheetsCount: 0,
        openSalaryAdvancesCount: 0,
        openSalaryAdvanceAmount: '0',
        blockingItemsCount: 0,
        draftPayroll: null,
      },
      readyToCompleteTermination: true,
    };

    const keys = cache.current;
    keys.setQueryData(
      [
        'hr',
        'offboarding',
        'checklist',
        { employeeId: empId, endedOn: new Date().toISOString().slice(0, 10) },
      ],
      checklist,
    );
    // Also seed with Vietnam today just in case UTC date differs near midnight ICT.
    const vnToday = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
    keys.setQueryData(
      ['hr', 'offboarding', 'checklist', { employeeId: empId, endedOn: vnToday }],
      checklist,
    );

    const html = wrap(<HrOffboardingPanel employeeId={empId} />, 'vi');
    expect(html).toContain('hr-offboarding-leave-settle-box');
    expect(html).toContain('hr-offboarding-settle-leave-btn');
    expect(html).toContain('max-md:min-h-11');
  });
});
