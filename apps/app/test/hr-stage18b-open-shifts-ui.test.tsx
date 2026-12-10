// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  formatHrChatNotificationText,
  type HrSelfShiftOpenSlotListResult,
  type HrSelfShiftsResult,
  type HrShiftOpenClaimListResult,
  type HrShiftOpenSlotListResult,
  type HrShiftRosterResult,
} from '@ludy/kernel-contract';
import { HrSelfShiftsCard } from '../src/components/hr-self-shifts-card.tsx';
import { HrShiftsPanel } from '../src/components/hr-shifts-panel.tsx';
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

describe('HR Stage 18 S18-2 Open Shifts & Bidding UI & i18n (#7865)', () => {
  beforeEach(() => {
    cache.current.clear();
  });

  it('maintains vi/en parity for Stage 18-2 open shift commands, errors, and UI keys', () => {
    expect(Object.keys(viMessages.hrAttendance.shifts).sort()).toEqual(
      Object.keys(enMessages.hrAttendance.shifts).sort(),
    );
    expect(Object.keys(viMessages.hrAttendance.shifts.openSlotStatuses).sort()).toEqual(
      Object.keys(enMessages.hrAttendance.shifts.openSlotStatuses).sort(),
    );
    expect(Object.keys(viMessages.hrMy.shifts).sort()).toEqual(
      Object.keys(enMessages.hrMy.shifts).sort(),
    );
    expect(Object.keys(viMessages.hrMy.shifts.openIneligible).sort()).toEqual(
      Object.keys(enMessages.hrMy.shifts.openIneligible).sort(),
    );
    expect(Object.keys(viMessages.commands.hr.shift.open_slot).sort()).toEqual(
      Object.keys(enMessages.commands.hr.shift.open_slot).sort(),
    );
    expect(Object.keys(viMessages.commands.hr.shift.open_claim).sort()).toEqual(
      Object.keys(enMessages.commands.hr.shift.open_claim).sort(),
    );
    expect(Object.keys(viMessages.commands.hr.self.shift.open_slot).sort()).toEqual(
      Object.keys(enMessages.commands.hr.self.shift.open_slot).sort(),
    );
    expect(Object.keys(viMessages.commands.hr.self.shift.open_claim).sort()).toEqual(
      Object.keys(enMessages.commands.hr.self.shift.open_claim).sort(),
    );

    const stage18bErrors = [
      'HR_SHIFT_OPEN_SLOT_NOT_OPEN',
      'HR_SHIFT_OPEN_CLAIM_NOT_PENDING',
      'HR_SHIFT_OPEN_CLAIM_DUPLICATE',
      'HR_SHIFT_OPEN_CLAIM_CAPACITY_FULL',
      'HR_SHIFT_OPEN_CLAIM_INELIGIBLE',
    ] as const;
    for (const code of stage18bErrors) {
      expect(KERNEL_ERROR_CODES).toContain(code);
      expect(viMessages.kernelErrors.codes[code]).toBeTruthy();
      expect(enMessages.kernelErrors.codes[code]).toBeTruthy();
    }
  });

  it('formats PDPL-safe open_shift_decision chat notifications in vi and en without PII', () => {
    const approvedVi = formatHrChatNotificationText({
      lang: 'vi',
      kind: 'open_shift_decision',
      summaryMeta: { status: 'approved', date: '2027-04-23' },
      deepLinkUrl: 'https://app.ludy.vn/o/demo/hr/my',
    });
    expect(approvedVi).toBe('Ludy HR: Dang ky nhan ca trong da duoc duyet (2027-04-23)\nhttps://app.ludy.vn/o/demo/hr/my');

    const rejectedEn = formatHrChatNotificationText({
      lang: 'en',
      kind: 'open_shift_decision',
      summaryMeta: { status: 'rejected', date: '2027-04-23' },
      deepLinkUrl: 'https://app.ludy.vn/o/demo/hr/my',
    });
    expect(rejectedEn).toBe('Ludy HR: Open shift claim rejected (2027-04-23)\nhttps://app.ludy.vn/o/demo/hr/my');
  });

  it('renders manager open slots, pending claims with conflict badges, and self-service bidding in vi and en', () => {
    const todayVn = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
    const [y, m, d] = todayVn.split('-').map(Number);
    const dow = new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
    const weekStartNow = new Date(Date.UTC(y!, m! - 1, d! - ((dow + 6) % 7))).toISOString().slice(0, 10);

    const leId = '00000000-0000-7000-8000-000000000001';
    const slotId = '00000000-0000-7000-8000-000000000101';
    const slotIdIneligible = '00000000-0000-7000-8000-000000000102';
    const claimId = '00000000-0000-7000-8000-000000000201';

    const rosterData: HrShiftRosterResult = {
      legalEntityId: leId,
      weekStart: weekStartNow,
      weekEnd: weekStartNow,
      canManageOrgRoster: true,
      manageableDepartmentIds: [],
      templates: [
        {
          id: '00000000-0000-7000-8000-000000000010',
          legalEntityId: leId,
          code: 'CA_SANG',
          name: 'Ca sáng',
          startMinute: 360,
          endMinute: 840,
          breakMinutes: 0,
          graceLateMinutes: 15,
          graceEarlyMinutes: 15,
          crossesMidnight: false,
          durationMinutes: 480,
          archivedAt: null,
          updatedAt: '2027-04-19T00:00:00.000Z',
        },
      ],
      employees: [
        {
          id: '00000000-0000-7000-8000-000000000020',
          displayName: 'Nguyễn Văn An',
          departmentId: null,
          departmentName: null,
        },
      ],
      assignments: [],
      draftCount: 0,
      publishedCount: 0,
      pendingSwapsCount: 0,
    };

    const openSlotsData: HrShiftOpenSlotListResult = {
      legalEntityId: leId,
      slots: [
        {
          id: slotId,
          legalEntityId: leId,
          departmentId: null,
          departmentName: null,
          shiftTemplateId: '00000000-0000-7000-8000-000000000010',
          shiftCode: 'CA_SANG',
          shiftName: 'Ca sáng',
          startMinute: 360,
          endMinute: 840,
          breakMinutes: 0,
          crossesMidnight: false,
          workDate: weekStartNow,
          slotsNeeded: 2,
          approvedCount: 0,
          pendingCount: 1,
          remainingSlots: 2,
          status: 'open',
          note: 'Cần thêm nhân sự',
          createdAt: '2027-04-19T00:00:00.000Z',
          updatedAt: '2027-04-19T00:00:00.000Z',
        },
      ],
    };

    const openClaimsData: HrShiftOpenClaimListResult = {
      legalEntityId: leId,
      claims: [
        {
          id: claimId,
          legalEntityId: leId,
          openSlotId: slotId,
          workDate: weekStartNow,
          departmentId: null,
          departmentName: null,
          shiftTemplateId: '00000000-0000-7000-8000-000000000010',
          shiftCode: 'CA_SANG',
          shiftName: 'Ca sáng',
          startMinute: 360,
          endMinute: 840,
          crossesMidnight: false,
          slotStatus: 'open',
          slotsNeeded: 2,
          employeeId: '00000000-0000-7000-8000-000000000020',
          employeeName: 'Nguyễn Văn An',
          employeeDepartmentId: null,
          employeeDepartmentName: null,
          status: 'pending',
          note: 'Em rảnh sáng nay',
          reviewedBy: null,
          reviewedAt: null,
          reviewNote: null,
          hasRestConflict: true,
          hasLeaveConflict: false,
          createdAt: '2027-04-19T00:00:00.000Z',
          updatedAt: '2027-04-19T00:00:00.000Z',
        },
      ],
    };

    cache.current.setQueryData(
      ['hr', 'shifts', 'roster', 'get', { legalEntityId: leId, weekStart: weekStartNow }],
      rosterData,
    );
    cache.current.setQueryData(
      ['hr', 'shifts', 'swaps', 'list', { legalEntityId: leId }],
      { legalEntityId: leId, swaps: [] },
    );
    cache.current.setQueryData(
      ['hr', 'shifts', 'openSlots', 'list', { legalEntityId: leId, weekStart: weekStartNow }],
      openSlotsData,
    );
    cache.current.setQueryData(
      ['hr', 'shifts', 'openClaims', 'list', { legalEntityId: leId, weekStart: weekStartNow }],
      openClaimsData,
    );

    const mgrVi = wrap(<HrShiftsPanel legalEntityId={leId} canManageOrgRoster={true} />, 'vi');
    expect(mgrVi).toContain('data-testid="hr-shifts-open-card"');
    expect(mgrVi).toContain(`data-testid="hr-open-slot-row-${slotId}"`);
    expect(mgrVi).toContain(`data-testid="hr-open-claim-rest-conflict-${claimId}"`);
    expect(mgrVi).toContain(`data-testid="hr-open-claim-approve-${claimId}"`);
    expect(mgrVi).toContain('Nghỉ &lt; 12h / trùng ca');

    const mgrEn = wrap(<HrShiftsPanel legalEntityId={leId} canManageOrgRoster={true} />, 'en');
    expect(mgrEn).toContain('Open shifts &amp; pickup claims');
    expect(mgrEn).toContain('Rest &lt; 12h / overlap');
    expect(mgrEn).toContain('Approve claim');

    const selfShiftsData: HrSelfShiftsResult = {
      employeeId: '00000000-0000-7000-8000-000000000020',
      legalEntityId: leId,
      departmentId: null,
      weekStart: weekStartNow,
      weekEnd: weekStartNow,
      assignments: [],
      peerCandidates: [],
      swaps: [],
    };
    const selfOpenData: HrSelfShiftOpenSlotListResult = {
      employeeId: '00000000-0000-7000-8000-000000000020',
      legalEntityId: leId,
      departmentId: null,
      weekStart: weekStartNow,
      weekEnd: weekStartNow,
      slots: [
        {
          id: slotId,
          legalEntityId: leId,
          departmentId: null,
          departmentName: null,
          shiftTemplateId: '00000000-0000-7000-8000-000000000010',
          shiftCode: 'CA_SANG',
          shiftName: 'Ca sáng',
          startMinute: 360,
          endMinute: 840,
          breakMinutes: 0,
          crossesMidnight: false,
          workDate: weekStartNow,
          slotsNeeded: 2,
          remainingSlots: 2,
          status: 'open',
          note: null,
          claimId: null,
          claimStatus: null,
          claimNote: null,
          eligible: true,
          ineligibleReason: null,
        },
        {
          id: slotIdIneligible,
          legalEntityId: leId,
          departmentId: null,
          departmentName: null,
          shiftTemplateId: '00000000-0000-7000-8000-000000000010',
          shiftCode: 'CA_SANG',
          shiftName: 'Ca sáng',
          startMinute: 360,
          endMinute: 840,
          breakMinutes: 0,
          crossesMidnight: false,
          workDate: weekStartNow,
          slotsNeeded: 1,
          remainingSlots: 1,
          status: 'open',
          note: null,
          claimId: null,
          claimStatus: null,
          claimNote: null,
          eligible: false,
          ineligibleReason: 'short_rest',
        },
      ],
    };

    cache.current.setQueryData(['hr', 'self', 'shifts', 'list', { weekStart: weekStartNow }], selfShiftsData);
    cache.current.setQueryData(
      ['hr', 'self', 'shifts', 'openSlots', 'list', { weekStart: weekStartNow }],
      selfOpenData,
    );

    const selfVi = wrap(<HrSelfShiftsCard />, 'vi');
    expect(selfVi).toContain('data-testid="hr-my-open-slots-list"');
    expect(selfVi).toContain(`data-testid="hr-my-open-slot-claim-${slotId}"`);
    expect(selfVi).toContain(`data-testid="hr-my-open-slot-ineligible-${slotIdIneligible}"`);
    expect(selfVi).toContain('Đăng ký nhận ca');
    expect(selfVi).toContain('Nghỉ &lt; 12 giờ');

    const selfEn = wrap(<HrSelfShiftsCard />, 'en');
    expect(selfEn).toContain('Available open shifts');
    expect(selfEn).toContain('Claim shift');
    expect(selfEn).toContain('Rest &lt; 12h');
  });
});
