// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 38A S38A-3 (#9863): Unit tests for multi-branch shift operations workbench, zero-setup default,
// understaffing gap fill, Art. 107 OT cap warning banners, salary-safe branch summary, geofence branch linkage,
// self-service branch badges, and VyTasksRail HR watches.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  vietnamToday,
  type HrActionFeedItem,
  type HrBranchSummaryResult,
  type HrOtCapWarning,
  type HrOvertimeRequestView,
  type HrSelfShiftOpenSlotListResult,
  type HrSelfShiftsResult,
  type HrShiftCoverageBranchGapsResult,
  type HrShiftOpenSlotCreate,
  type HrShiftRosterResult,
  type HrShiftScheduleAiResult,
  type HrShiftSwapListResult,
  type HrWorkLocationListResult,
  type HrWorkLocationView,
  type HrWorkplaceGeofenceView,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  openSlotCreateSpy: vi.fn<(input: HrShiftOpenSlotCreate) => Promise<unknown>>(),
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'demo-org' }),
  Link: ({ children, to, ...rest }: Record<string, unknown>) => (
    <a href={String(to ?? '')} {...rest}>
      {children as never}
    </a>
  ),
}));

vi.mock('../src/lib/http-fetch.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/http-fetch.ts')>();
  return {
    ...actual,
    getCurrentOrg: () => 'demo-org',
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: () => new Promise(() => undefined),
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
    client: {
      hr: {
        shifts: {
          openSlots: {
            create: (input: HrShiftOpenSlotCreate) => testState.openSlotCreateSpy(input),
          },
        },
      },
    },
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { HrBranchSummaryCard } = await import('../src/components/hr-branch-summary-card.tsx');
const { HrGeofencePanel } = await import('../src/components/hr-geofence-panel.tsx');
const { HrOtCapWarningsBanner } = await import('../src/components/hr-ot-cap-warnings-banner.tsx');
const { HrSelfShiftsCard } = await import('../src/components/hr-self-shifts-card.tsx');
const { HrShiftScheduleAiPanel } = await import('../src/components/hr-shift-schedule-ai-panel.tsx');
const { HrShiftsPanel, addDaysLocal, mondayOfWeekLocal } = await import('../src/components/hr-shifts-panel.tsx');
const { HrOvertimeReviewQueue } = await import('../src/components/hr-stage5b-queues.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { hrWatchHref, hrWatchStatus, hrWatchesToTasks, safeHrHref } = await import('../src/lib/vy-hr-watches.ts');

const LE_ID = '00000000-0000-7000-8000-000000000001';
const LOC_Q1_ID = '00000000-0000-7000-8000-000000000011';
const LOC_Q7_ID = '00000000-0000-7000-8000-000000000012';
const TPL_MORNING_ID = '00000000-0000-7000-8000-000000000021';
const EMP_1_ID = '00000000-0000-7000-8000-000000000031';
const EMP_2_ID = '00000000-0000-7000-8000-000000000032';
const TARGET_1_ID = '00000000-0000-7000-8000-000000000041';
const TARGET_2_ID = '00000000-0000-7000-8000-000000000042';
const ASSIGN_1_ID = '00000000-0000-7000-8000-000000000051';
const SWAP_1_ID = '00000000-0000-7000-8000-000000000061';
const SLOT_1_ID = '00000000-0000-7000-8000-000000000071';
const OT_REQ_1_ID = '00000000-0000-7000-8000-000000000081';
const GEO_1_ID = '00000000-0000-7000-8000-000000000091';
const DEPT_BAR_ID = '00000000-0000-7000-8000-000000000095';

const WEEK_START = mondayOfWeekLocal(vietnamToday(new Date()));
const WEEK_END = addDaysLocal(WEEK_START, 6);

const SAMPLE_LOCATIONS: readonly HrWorkLocationView[] = [
  {
    id: LOC_Q1_ID,
    legalEntityId: LE_ID,
    code: 'CN_Q1',
    name: 'Cửa hàng Quận 1',
    address: '12 Lê Lợi, Q.1, TP.HCM',
    managerUserId: null,
    managerName: null,
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  },
  {
    id: LOC_Q7_ID,
    legalEntityId: LE_ID,
    code: 'CN_Q7',
    name: 'Cửa hàng Quận 7',
    address: '88 Nguyễn Văn Linh, Q.7, TP.HCM',
    managerUserId: null,
    managerName: 'Trần Minh',
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  },
];

const SAMPLE_OT_WARNINGS: readonly HrOtCapWarning[] = [
  {
    code: 'daily_combined_12h_exceeded',
    severity: 'critical',
    actualHours: '13.5',
    limitHours: '12',
    percentOfCap: 112.5,
    ruleRef: 'Art. 107(2)(b)',
  },
  {
    code: 'monthly_ot_near_cap',
    severity: 'warn',
    actualHours: '34',
    limitHours: '40',
    percentOfCap: 85,
    ruleRef: 'Art. 107(2)(b)',
  },
  {
    code: 'annual_ot_exceeded',
    severity: 'critical',
    actualHours: '208',
    limitHours: '200',
    percentOfCap: 104,
    ruleRef: 'Art. 107(2)-(3)',
  },
];

function buildRoster(withBranchAndWarnings: boolean): HrShiftRosterResult {
  return {
    legalEntityId: LE_ID,
    weekStart: WEEK_START,
    weekEnd: WEEK_END,
    canManageOrgRoster: true,
    manageableDepartmentIds: [],
    manageableLocationIds: withBranchAndWarnings ? [LOC_Q1_ID, LOC_Q7_ID] : [],
    templates: [
      {
        id: TPL_MORNING_ID,
        legalEntityId: LE_ID,
        code: 'CA_SANG',
        name: 'Ca sáng',
        startMinute: 480,
        endMinute: 960,
        breakMinutes: 60,
        graceLateMinutes: 15,
        graceEarlyMinutes: 15,
        crossesMidnight: false,
        durationMinutes: 420,
        archivedAt: null,
        updatedAt: '2026-12-01T00:00:00Z',
      },
    ],
    employees: [
      { id: EMP_1_ID, displayName: 'Nguyễn An', departmentId: null, departmentName: 'Vận hành' },
    ],
    assignments: [
      {
        id: ASSIGN_1_ID,
        legalEntityId: LE_ID,
        employeeId: EMP_1_ID,
        employeeName: 'Nguyễn An',
        departmentId: null,
        departmentName: 'Vận hành',
        ...(withBranchAndWarnings
          ? {
              workLocationId: LOC_Q1_ID,
              workLocationCode: 'CN_Q1',
              workLocationName: 'Cửa hàng Quận 1',
              otCapWarnings: [SAMPLE_OT_WARNINGS[0]!],
            }
          : {}),
        shiftTemplateId: TPL_MORNING_ID,
        shiftCode: 'CA_SANG',
        shiftName: 'Ca sáng',
        startMinute: 480,
        endMinute: 960,
        breakMinutes: 60,
        graceLateMinutes: 15,
        graceEarlyMinutes: 15,
        crossesMidnight: false,
        workDate: WEEK_START,
        note: null,
        publishStatus: 'published',
        publishedAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
      },
    ],
    draftCount: 0,
    publishedCount: 1,
    pendingSwapsCount: withBranchAndWarnings ? 1 : 0,
  };
}

function buildBranchSummary(includesLaborCost: boolean): HrBranchSummaryResult {
  const laborCost = {
    estimatedNormalCostVnd: '18500000',
    estimatedOvertimeCostVnd: '3200000',
    estimatedTotalLaborCostVnd: '21700000',
    overtimeMultiplierRules: [
      { dayType: 'weekday' as const, multiplierPercent: 150, ruleId: 'overtime_multiples.normal_day', status: 'commentary' as const },
    ],
    employeesWithWageRateCount: 8,
    employeesMissingWageRateCount: 0,
  };
  return {
    legalEntityId: LE_ID,
    dateFrom: WEEK_START,
    dateTo: WEEK_END,
    includesLaborCost,
    branches: [
      {
        workLocationId: LOC_Q1_ID,
        workLocationCode: 'CN_Q1',
        workLocationName: 'Cửa hàng Quận 1',
        managerUserId: null,
        scheduledShifts: 18,
        targetHeadcountTotal: 21,
        coveragePercent: 86,
        understaffedCount: 2,
        criticalUnderstaffedCount: 1,
        workedHours: '142.5',
        lateCount: 2,
        earlyLeaveCount: 0,
        missingCheckoutCount: 1,
        outOfZoneCount: 1,
        overtimeHours: '12.0',
        otCapAlertCount: 1,
        floaterHoursLent: '4.0',
        floaterHoursBorrowed: '8.0',
        ...(includesLaborCost ? { laborCost } : {}),
      },
    ],
    totals: {
      scheduledShifts: 18,
      targetHeadcountTotal: 21,
      coveragePercent: 86,
      understaffedCount: 2,
      criticalUnderstaffedCount: 1,
      workedHours: '142.5',
      lateCount: 2,
      earlyLeaveCount: 0,
      missingCheckoutCount: 1,
      outOfZoneCount: 1,
      overtimeHours: '12.0',
      otCapAlertCount: 1,
      floaterHoursLent: '4.0',
      floaterHoursBorrowed: '8.0',
      ...(includesLaborCost ? { laborCost } : {}),
    },
  };
}

function wrap(ui: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.queryClient}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

function collectKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectKeys(v as Record<string, unknown>, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('HR Stage 38A S38A-3 Multi-Branch Shift Operations Web UI (#9863)', () => {
  beforeEach(() => {
    testState.queryClient.clear();
    testState.openSlotCreateSpy.mockReset();
  });

  afterEach(() => {
    setActiveLocale('vi');
  });

  it('keeps strict vi/en i18n parity with zero em/en dashes and zero coworker chat triggers', () => {
    expect(collectKeys(viMessages.hrAttendance.shifts)).toEqual(
      collectKeys(enMessages.hrAttendance.shifts),
    );
    expect(collectKeys(viMessages.hrAttendance.geofence)).toEqual(
      collectKeys(enMessages.hrAttendance.geofence),
    );
    expect(collectKeys(viMessages.hrMy.shifts)).toEqual(
      collectKeys(enMessages.hrMy.shifts),
    );
    expect(viMessages.hrEmployees.actionFeed.items['shift-understaffed']).toBeTruthy();
    expect(enMessages.hrEmployees.actionFeed.items['shift-understaffed']).toBeTruthy();
    expect(viMessages.hrEmployees.actionFeed.items['overtime-cap-risk']).toBeTruthy();
    expect(enMessages.hrEmployees.actionFeed.items['overtime-cap-risk']).toBeTruthy();

    const serializedNew = JSON.stringify([
      viMessages.hrAttendance.shifts.otCapWarnings,
      enMessages.hrAttendance.shifts.otCapWarnings,
      viMessages.hrAttendance.shifts.branches,
      enMessages.hrAttendance.shifts.branches,
      viMessages.hrAttendance.shifts.branchGaps,
      enMessages.hrAttendance.shifts.branchGaps,
      viMessages.hrAttendance.shifts.branchDrawer,
      enMessages.hrAttendance.shifts.branchDrawer,
      viMessages.hrAttendance.shifts.branchSummary,
      enMessages.hrAttendance.shifts.branchSummary,
    ]);
    expect(serializedNew).not.toMatch(/[–—]/);
    expect(serializedNew).not.toMatch(/Hỏi Ly|Ask Ly/i);
  });

  it('hides multi-branch filter pills and summary in zero-setup single-location mode while keeping Add branch', () => {
    const emptyLocations: HrWorkLocationListResult = { legalEntityId: LE_ID, locations: [] };
    testState.queryClient.setQueryData(
      ['hr', 'workLocations', 'list', { legalEntityId: LE_ID, includeArchived: false }],
      emptyLocations,
    );
    testState.queryClient.setQueryData(
      ['hr', 'shifts', 'roster', 'get', { legalEntityId: LE_ID, weekStart: WEEK_START }],
      buildRoster(false),
    );

    const htmlVi = wrap(<HrShiftsPanel legalEntityId={LE_ID} canManageOrgRoster={true} />, 'vi');
    expect(htmlVi).toContain('data-testid="hr-shifts-grid"');
    expect(htmlVi).toContain('data-testid="hr-shifts-add-branch-btn"');
    expect(htmlVi).toContain('Thêm chi nhánh');
    expect(htmlVi).not.toContain('data-testid="hr-shifts-branch-filter-bar"');
    expect(htmlVi).not.toContain('data-testid="hr-shifts-branch-gaps-card"');
    expect(htmlVi).not.toContain('data-testid="hr-branch-summary-card"');
    expect(htmlVi).not.toContain('Hỏi Ly');
  });

  it('renders multi-branch filter pills, understaffing gap badges, floater suggestions, and 1-click cross-branch gap fill', async () => {
    const locationsRes: HrWorkLocationListResult = {
      legalEntityId: LE_ID,
      locations: [...SAMPLE_LOCATIONS],
    };
    const gapsRes: HrShiftCoverageBranchGapsResult = {
      legalEntityId: LE_ID,
      dateFrom: WEEK_START,
      dateTo: WEEK_END,
      criticalCount: 1,
      warnCount: 1,
      totalGaps: 2,
      manageableLocationIds: [LOC_Q1_ID, LOC_Q7_ID],
      gaps: [
        {
          targetId: TARGET_1_ID,
          workLocationId: LOC_Q1_ID,
          workLocationCode: 'CN_Q1',
          workLocationName: 'Cửa hàng Quận 1',
          departmentId: null,
          departmentName: null,
          shiftTemplateId: TPL_MORNING_ID,
          shiftCode: 'CA_SANG',
          shiftName: 'Ca sáng',
          workDate: WEEK_START,
          dayOfWeek: 1,
          assignedCount: 1,
          minHeadcount: 3,
          targetHeadcount: 4,
          shortfallMin: 2,
          shortfallTarget: 3,
          severity: 'critical',
          candidates: [
            {
              employeeId: EMP_2_ID,
              displayName: 'Lê Bình',
              departmentId: null,
              departmentName: 'Vận hành',
              homeLocationId: LOC_Q7_ID,
              homeLocationCode: 'CN_Q7',
              homeLocationName: 'Cửa hàng Quận 7',
              isCrossBranch: true,
              weeklyShiftCount: 3,
              monthlyOtUsedHours: '8',
              monthlyOtRemainingHours: '32',
              annualOtUsedHours: '40',
              annualOtRemainingHours: '160',
              otCapWarnings: [],
            },
          ],
        },
        {
          targetId: TARGET_2_ID,
          workLocationId: LOC_Q7_ID,
          workLocationCode: 'CN_Q7',
          workLocationName: 'Cửa hàng Quận 7',
          departmentId: null,
          departmentName: null,
          shiftTemplateId: TPL_MORNING_ID,
          shiftCode: 'CA_SANG',
          shiftName: 'Ca sáng',
          workDate: addDaysLocal(WEEK_START, 1),
          dayOfWeek: 2,
          assignedCount: 2,
          minHeadcount: 2,
          targetHeadcount: 3,
          shortfallMin: 0,
          shortfallTarget: 1,
          severity: 'warn',
          candidates: [],
        },
      ],
    };
    const swapsRes: HrShiftSwapListResult = {
      legalEntityId: LE_ID,
      swaps: [
        {
          id: SWAP_1_ID,
          legalEntityId: LE_ID,
          requesterEmployeeId: EMP_1_ID,
          requesterName: 'Nguyễn An',
          targetEmployeeId: EMP_2_ID,
          targetName: 'Lê Bình',
          requesterAssignmentId: ASSIGN_1_ID,
          requesterShiftCode: 'CA_SANG',
          requesterShiftName: 'Ca sáng',
          targetAssignmentId: null,
          targetShiftCode: null,
          targetShiftName: null,
          departmentId: null,
          departmentName: null,
          workDate: WEEK_START,
          reason: 'Bận việc gia đình',
          status: 'pending',
          decidedBy: null,
          decidedAt: null,
          decisionNote: null,
          createdAt: '2026-12-01T00:00:00Z',
          updatedAt: '2026-12-01T00:00:00Z',
          otCapWarnings: [SAMPLE_OT_WARNINGS[1]!],
        },
      ],
    };

    testState.queryClient.setQueryData(
      ['hr', 'workLocations', 'list', { legalEntityId: LE_ID, includeArchived: false }],
      locationsRes,
    );
    testState.queryClient.setQueryData(
      ['hr', 'shifts', 'roster', 'get', { legalEntityId: LE_ID, weekStart: WEEK_START }],
      buildRoster(true),
    );
    testState.queryClient.setQueryData(
      ['hr', 'shifts', 'coverage', 'branchGaps', { legalEntityId: LE_ID, weekStart: WEEK_START, includeCandidates: true }],
      gapsRes,
    );
    testState.queryClient.setQueryData(
      ['hr', 'shifts', 'swaps', 'list', { legalEntityId: LE_ID }],
      swapsRes,
    );
    testState.queryClient.setQueryData(
      ['hr', 'workLocations', 'summary', { legalEntityId: LE_ID, dateFrom: WEEK_START, dateTo: WEEK_END }],
      buildBranchSummary(true),
    );

    const html = wrap(<HrShiftsPanel legalEntityId={LE_ID} canManageOrgRoster={true} />, 'vi');
    expect(html).toContain('data-testid="hr-shifts-branch-filter-bar"');
    expect(html).toContain('data-testid="hr-shifts-branch-pill-all"');
    expect(html).toContain(`data-testid="hr-shifts-branch-pill-${LOC_Q1_ID}"`);
    expect(html).toContain(`data-testid="hr-shifts-branch-pill-${LOC_Q7_ID}"`);
    expect(html).toContain('data-testid="hr-shifts-branch-gaps-card"');
    expect(html).toContain('data-testid="hr-branch-gaps-critical-count"');
    expect(html).toContain('data-testid="hr-branch-gaps-warn-count"');
    expect(html).toContain('Mở ca bù thiếu (liên chi nhánh)');
    expect(html).toContain('Lê Bình');
    expect(html).toContain(`data-testid="hr-shift-branch-${ASSIGN_1_ID}"`);
    expect(html).toContain(`data-testid="hr-shift-ot-badge-${ASSIGN_1_ID}"`);
    expect(html).toContain(`data-testid="hr-shift-swap-ot-warnings-${SWAP_1_ID}"`);
    expect(html).toContain('data-testid="hr-branch-summary-card"');

    // Interactive check: 1-click gap fill opens open-slot form prefilled with workLocationId + crossBranchAllowed: true.
    testState.openSlotCreateSpy.mockResolvedValueOnce({ id: SLOT_1_ID });
    const dom = createScopedDomHarness();
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
    try {
      setActiveLocale('vi');
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <HrShiftsPanel legalEntityId={LE_ID} canManageOrgRoster={true} />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      const gapBtn = container.querySelector(`[data-testid="hr-branch-gap-open-slot-${TARGET_1_ID}-${WEEK_START}"]`);
      expect(gapBtn).not.toBeNull();
      await act(async () => {
        clickNode(gapBtn!);
      });

      const openSlotForm = container.querySelector('[data-testid="hr-shifts-open-slot-form"]');
      expect(openSlotForm).not.toBeNull();
      const branchSelect = container.querySelector('[data-testid="hr-shifts-open-slot-branch"]');
      expect(branchSelect?.value).toBe(LOC_Q1_ID);

      const submitBtn = container.querySelector('[data-testid="hr-shifts-open-slot-submit"]');
      expect(submitBtn).not.toBeNull();
      await act(async () => {
        openSlotForm!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      });

      expect(testState.openSlotCreateSpy).toHaveBeenCalledTimes(1);
      expect(testState.openSlotCreateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          shiftTemplateId: TPL_MORNING_ID,
          workDate: WEEK_START,
          workLocationId: LOC_Q1_ID,
          crossBranchAllowed: true,
          broadcastToFloaters: true,
          slotsNeeded: 2,
        }),
      );
    } finally {
      await dom.teardownScopedDom();
    }
  });

  it('displays Art. 107 OT cap warning banners across daily 12h, monthly 40h, and annual 200h/300h caps and in OT review queue', () => {
    const bannerVi = wrap(<HrOtCapWarningsBanner warnings={SAMPLE_OT_WARNINGS} />, 'vi');
    expect(bannerVi).toContain('data-severity="critical"');
    expect(bannerVi).toContain('13.5');
    expect(bannerVi).toContain('12');
    expect(bannerVi).toContain('34/40');
    expect(bannerVi).toContain('208/200');
    expect(bannerVi).toContain('Art. 107');

    const bannerEn = wrap(<HrOtCapWarningsBanner warnings={[SAMPLE_OT_WARNINGS[1]!]} />, 'en');
    expect(bannerEn).toContain('data-severity="warn"');
    expect(bannerEn).toContain('Near 40h/mo');

    const otRows: HrOvertimeRequestView[] = [
      {
        id: OT_REQ_1_ID,
        employeeId: EMP_1_ID,
        employeeName: 'Nguyễn An',
        legalEntityId: LE_ID,
        departmentId: null,
        departmentName: 'Vận hành',
        month: WEEK_START.slice(0, 7),
        workDate: WEEK_START,
        hours: '4',
        dayType: 'weekday',
        isNight: false,
        creditToCompOff: false,
        multiplierPercent: 150,
        ruleStatus: 'commentary',
        ruleId: 'overtime_multiples.normal_day',
        status: 'pending_final',
        l1ApproverUserId: null,
        l1ActedAt: null,
        finalActedBy: null,
        finalActedAt: null,
        reason: 'Tăng ca cuối tuần',
        decisionNote: null,
        monthHoursTotal: '42',
        exceedsMonthlyCap: true,
        dayHoursTotal: '12',
        exceedsDailyCap: false,
        yearHoursTotal: '208',
        annualCapHours: 200,
        nearAnnualCap: true,
        exceedsAnnualCap: true,
        otCapWarnings: [...SAMPLE_OT_WARNINGS],
        createdAt: '2026-12-01T00:00:00Z',
      },
    ];
    testState.queryClient.setQueryData(['hr', 'overtimeRequests', 'list', { limit: 100 }], otRows);
    testState.queryClient.setQueryData(
      ['hr', 'overtimeRequests', 'settings', 'get', {}],
      { requireL1: false, annualCapHours: 200 },
    );
    const queueHtml = wrap(<HrOvertimeReviewQueue />, 'vi');
    expect(queueHtml).toContain(`data-testid="hr-overtime-row-ot-warnings-${OT_REQ_1_ID}"`);
    expect(queueHtml).toContain('Vượt 12g/ngày');
  });

  it('shows VND estimated labor cost ONLY for owner/admin and strictly hides it for branch managers', () => {
    const adminHtml = wrap(
      <HrBranchSummaryCard
        legalEntityId={LE_ID}
        weekStart={WEEK_START}
        isOwnerOrAdmin={true}
        initialSummaryOverride={buildBranchSummary(true)}
      />,
      'vi',
    );
    expect(adminHtml).toContain('Chi phí nhân công ước tính');
    expect(adminHtml).toContain(`data-testid="hr-branch-summary-cost-${LOC_Q1_ID}"`);
    expect(adminHtml).toContain('21.700.000');
    expect(adminHtml).toContain('data-testid="hr-branch-summary-cost-note"');

    // Branch manager: NEVER render VND/labor cost UI even if a payload accidentally included laborCost.
    const managerWithPayloadHtml = wrap(
      <HrBranchSummaryCard
        legalEntityId={LE_ID}
        weekStart={WEEK_START}
        isOwnerOrAdmin={false}
        initialSummaryOverride={buildBranchSummary(true)}
      />,
      'vi',
    );
    expect(managerWithPayloadHtml).not.toContain('Chi phí nhân công ước tính');
    expect(managerWithPayloadHtml).not.toContain(`data-testid="hr-branch-summary-cost-${LOC_Q1_ID}"`);
    expect(managerWithPayloadHtml).not.toContain('21.700.000');
    expect(managerWithPayloadHtml).not.toContain('data-testid="hr-branch-summary-cost-note"');
    expect(managerWithPayloadHtml).toContain('CN_Q1');
    expect(managerWithPayloadHtml).toContain('86%');

    const managerOmittedHtml = wrap(
      <HrBranchSummaryCard
        legalEntityId={LE_ID}
        weekStart={WEEK_START}
        isOwnerOrAdmin={false}
        initialSummaryOverride={buildBranchSummary(false)}
      />,
      'en',
    );
    expect(managerOmittedHtml).not.toContain('Est. labor cost');
    expect(managerOmittedHtml).not.toContain('VND');

    // L1 department manager with no managed branches must not render branch pills, HrBranchSummaryCard, or drawer controls.
    testState.queryClient.setQueryData(
      ['hr', 'workLocations', 'list', { legalEntityId: LE_ID, includeArchived: false }],
      { legalEntityId: LE_ID, locations: [...SAMPLE_LOCATIONS] },
    );
    testState.queryClient.setQueryData(
      ['hr', 'shifts', 'roster', 'get', { legalEntityId: LE_ID, weekStart: WEEK_START }],
      {
        ...buildRoster(false),
        canManageOrgRoster: false,
        manageableDepartmentIds: ['00000000-0000-7000-8000-000000000099'],
        manageableLocationIds: [],
      },
    );
    const l1DeptOnlyHtml = wrap(<HrShiftsPanel legalEntityId={LE_ID} canManageOrgRoster={false} />, 'vi');
    expect(l1DeptOnlyHtml).not.toContain('data-testid="hr-shifts-branch-filter-bar"');
    expect(l1DeptOnlyHtml).not.toContain(`data-testid="hr-shifts-branch-pill-${LOC_Q1_ID}"`);
    expect(l1DeptOnlyHtml).not.toContain('data-testid="hr-branch-summary-card"');
    expect(l1DeptOnlyHtml).not.toContain('data-testid="hr-shifts-manage-branches-btn"');
  });

  it('scopes branch pills and cell/open-slot branch selects to manageableLocationIds for branch-only managers', async () => {
    testState.queryClient.setQueryData(
      ['hr', 'workLocations', 'list', { legalEntityId: LE_ID, includeArchived: false }],
      { legalEntityId: LE_ID, locations: [...SAMPLE_LOCATIONS] },
    );
    testState.queryClient.setQueryData(
      ['hr', 'shifts', 'roster', 'get', { legalEntityId: LE_ID, weekStart: WEEK_START }],
      {
        ...buildRoster(true),
        canManageOrgRoster: false,
        manageableDepartmentIds: [],
        manageableLocationIds: [LOC_Q1_ID],
      },
    );
    testState.queryClient.setQueryData(
      ['hr', 'workLocations', 'summary', { legalEntityId: LE_ID, dateFrom: WEEK_START, dateTo: WEEK_END }],
      buildBranchSummary(false),
    );

    const branchMgrHtml = wrap(<HrShiftsPanel legalEntityId={LE_ID} canManageOrgRoster={false} />, 'vi');
    expect(branchMgrHtml).toContain('data-testid="hr-shifts-branch-filter-bar"');
    expect(branchMgrHtml).toContain(`data-testid="hr-shifts-branch-pill-${LOC_Q1_ID}"`);
    expect(branchMgrHtml).not.toContain(`data-testid="hr-shifts-branch-pill-${LOC_Q7_ID}"`);
    expect(branchMgrHtml).toContain('data-testid="hr-branch-summary-card"');
    expect(branchMgrHtml).not.toContain('Chi phí nhân công ước tính');

    // Interactive check: branch-only manager cell editor and new open-slot form default to LOC_Q1_ID with no empty option.
    const dom = createScopedDomHarness();
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
    try {
      setActiveLocale('vi');
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <HrShiftsPanel legalEntityId={LE_ID} canManageOrgRoster={false} />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      // Open cell editor on an empty day cell
      const emptyDayDate = addDaysLocal(WEEK_START, 1);
      const cellBtn = container.querySelector(`[data-testid="hr-shift-cell-${EMP_1_ID}-${emptyDayDate}"]`);
      expect(cellBtn).not.toBeNull();
      await act(async () => {
        clickNode(cellBtn!);
      });
      const cellBranch = container.querySelector('[data-testid="hr-shifts-cell-branch"]');
      expect(cellBranch).not.toBeNull();
      expect(cellBranch?.value).toBe(LOC_Q1_ID);
      expect(cellBranch?.options.map((o) => o.value)).toEqual([LOC_Q1_ID]);

      // Open new open-slot form
      const newOpenSlotBtn = container.querySelector('[data-testid="hr-shifts-open-slot-new"]');
      expect(newOpenSlotBtn).not.toBeNull();
      await act(async () => {
        clickNode(newOpenSlotBtn!);
      });
      const openSlotBranch = container.querySelector('[data-testid="hr-shifts-open-slot-branch"]');
      expect(openSlotBranch).not.toBeNull();
      expect(openSlotBranch?.value).toBe(LOC_Q1_ID);
      expect(openSlotBranch?.options.map((o) => o.value)).toEqual([LOC_Q1_ID]);
    } finally {
      await dom.teardownScopedDom();
    }
  });

  it('excludes unmanaged departments for branch-only managers whose employees have a non-null departmentId', async () => {
    const baseRoster = buildRoster(true);
    testState.queryClient.setQueryData(
      ['hr', 'workLocations', 'list', { legalEntityId: LE_ID, includeArchived: false }],
      { legalEntityId: LE_ID, locations: [...SAMPLE_LOCATIONS] },
    );
    testState.queryClient.setQueryData(
      ['hr', 'shifts', 'roster', 'get', { legalEntityId: LE_ID, weekStart: WEEK_START }],
      {
        ...baseRoster,
        canManageOrgRoster: false,
        manageableDepartmentIds: [],
        manageableLocationIds: [LOC_Q1_ID],
        employees: [
          {
            id: EMP_1_ID,
            displayName: 'Nguyễn An',
            departmentId: DEPT_BAR_ID,
            departmentName: 'Quầy bar',
          },
        ],
      },
    );
    const branchGapsWithDept: HrShiftCoverageBranchGapsResult = {
      legalEntityId: LE_ID,
      dateFrom: WEEK_START,
      dateTo: WEEK_END,
      criticalCount: 1,
      warnCount: 0,
      totalGaps: 1,
      manageableLocationIds: [LOC_Q1_ID],
      gaps: [
        {
          targetId: TARGET_1_ID,
          workLocationId: LOC_Q1_ID,
          workLocationCode: 'CN_Q1',
          workLocationName: 'Cửa hàng Quận 1',
          departmentId: DEPT_BAR_ID,
          departmentName: 'Quầy bar',
          shiftTemplateId: TPL_MORNING_ID,
          shiftCode: 'CA_SANG',
          shiftName: 'Ca sáng',
          workDate: WEEK_START,
          dayOfWeek: 1,
          assignedCount: 1,
          minHeadcount: 3,
          targetHeadcount: 4,
          shortfallMin: 2,
          shortfallTarget: 3,
          severity: 'critical',
          candidates: [],
        },
      ],
    };
    testState.queryClient.setQueryData(
      ['hr', 'shifts', 'coverage', 'branchGaps', { legalEntityId: LE_ID, weekStart: WEEK_START, includeCandidates: true }],
      branchGapsWithDept,
    );
    testState.queryClient.setQueryData(
      ['hr', 'workLocations', 'summary', { legalEntityId: LE_ID, dateFrom: WEEK_START, dateTo: WEEK_END }],
      buildBranchSummary(false),
    );

    const html = wrap(<HrShiftsPanel legalEntityId={LE_ID} canManageOrgRoster={false} />, 'vi');
    expect(html).not.toContain('data-testid="hr-shifts-dept-filter"');

    testState.openSlotCreateSpy.mockResolvedValue({ id: SLOT_1_ID });
    const dom = createScopedDomHarness();
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
    try {
      setActiveLocale('vi');
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <HrShiftsPanel legalEntityId={LE_ID} canManageOrgRoster={false} />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      expect(container.querySelector('[data-testid="hr-shifts-dept-filter"]')).toBeNull();

      // Open copy-week form: unmanaged department selector must remain hidden.
      const copyOpenBtn = container.querySelector('[data-testid="hr-shifts-copy-open"]');
      expect(copyOpenBtn).not.toBeNull();
      await act(async () => {
        clickNode(copyOpenBtn!);
      });
      expect(container.querySelector('[data-testid="hr-shifts-copy-dept"]')).toBeNull();

      // Open new open-slot form: no unmanaged department dropdown and submit omits departmentId.
      const newOpenSlotBtn = container.querySelector('[data-testid="hr-shifts-open-slot-new"]');
      expect(newOpenSlotBtn).not.toBeNull();
      await act(async () => {
        clickNode(newOpenSlotBtn!);
      });
      expect(container.querySelector('[data-testid="hr-shifts-open-slot-dept"]')).toBeNull();
      const openSlotBranch = container.querySelector('[data-testid="hr-shifts-open-slot-branch"]');
      expect(openSlotBranch?.value).toBe(LOC_Q1_ID);

      const openSlotForm = container.querySelector('[data-testid="hr-shifts-open-slot-form"]');
      expect(openSlotForm).not.toBeNull();
      await act(async () => {
        openSlotForm!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      });

      expect(testState.openSlotCreateSpy).toHaveBeenCalledTimes(1);
      const firstPayload = testState.openSlotCreateSpy.mock.calls[0]?.[0];
      expect(firstPayload?.workLocationId).toBe(LOC_Q1_ID);
      expect(firstPayload?.departmentId).toBeUndefined();

      // Trigger 1-click cross-branch gap fill for a gap that carries an unmanaged departmentId.
      const gapBtn = container.querySelector(`[data-testid="hr-branch-gap-open-slot-${TARGET_1_ID}-${WEEK_START}"]`);
      expect(gapBtn).not.toBeNull();
      await act(async () => {
        clickNode(gapBtn!);
      });
      const gapForm = container.querySelector('[data-testid="hr-shifts-open-slot-form"]');
      expect(gapForm).not.toBeNull();
      await act(async () => {
        gapForm!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      });

      expect(testState.openSlotCreateSpy).toHaveBeenCalledTimes(2);
      const secondPayload = testState.openSlotCreateSpy.mock.calls[1]?.[0];
      expect(secondPayload?.workLocationId).toBe(LOC_Q1_ID);
      expect(secondPayload?.crossBranchAllowed).toBe(true);
      expect(secondPayload?.departmentId).toBeUndefined();
    } finally {
      await dom.teardownScopedDom();
    }
  });

  it('links geofences to branches when branches exist and stays uncluttered with 0 branches', () => {
    const geofences: HrWorkplaceGeofenceView[] = [
      {
        id: GEO_1_ID,
        legalEntityId: LE_ID,
        workLocationId: LOC_Q1_ID,
        name: 'Điểm chấm công Q1',
        latitude: '10.776900',
        longitude: '106.700900',
        radiusMeters: 120,
        wifiSsid: 'Ludy-Q1',
        wifiBssid: null,
        enforcementMode: 'advisory',
        requireOnCheckout: false,
        enabled: true,
        updatedAt: '2026-12-01T00:00:00Z',
      },
    ];

    const singleLocHtml = wrap(
      <HrGeofencePanel
        legalEntityId={LE_ID}
        geofences={geofences}
        workLocations={[]}
        onChanged={async () => undefined}
      />,
      'vi',
    );
    expect(singleLocHtml).not.toContain(`data-testid="hr-attendance-geofence-branch-badge-${GEO_1_ID}"`);

    const multiBranchHtml = wrap(
      <HrGeofencePanel
        legalEntityId={LE_ID}
        geofences={geofences}
        workLocations={SAMPLE_LOCATIONS}
        onChanged={async () => undefined}
      />,
      'vi',
    );
    expect(multiBranchHtml).toContain(`data-testid="hr-attendance-geofence-branch-badge-${GEO_1_ID}"`);
    expect(multiBranchHtml).toContain('CN_Q1 - Cửa hàng Quận 1');
  });

  it('renders branch badges and cross-branch open-shift tags in HrSelfShiftsCard', () => {
    const selfShifts: HrSelfShiftsResult = {
      employeeId: EMP_1_ID,
      legalEntityId: LE_ID,
      departmentId: null,
      weekStart: WEEK_START,
      weekEnd: WEEK_END,
      assignments: [
        {
          id: ASSIGN_1_ID,
          legalEntityId: LE_ID,
          employeeId: EMP_1_ID,
          employeeName: 'Nguyễn An',
          departmentId: null,
          departmentName: null,
          workLocationId: LOC_Q1_ID,
          workLocationCode: 'CN_Q1',
          workLocationName: 'Cửa hàng Quận 1',
          shiftTemplateId: TPL_MORNING_ID,
          shiftCode: 'CA_SANG',
          shiftName: 'Ca sáng',
          startMinute: 480,
          endMinute: 960,
          breakMinutes: 60,
          graceLateMinutes: 15,
          graceEarlyMinutes: 15,
          crossesMidnight: false,
          workDate: WEEK_START,
          note: null,
          publishStatus: 'published',
          publishedAt: '2026-12-01T00:00:00Z',
          updatedAt: '2026-12-01T00:00:00Z',
        },
      ],
      peerCandidates: [],
      swaps: [],
    };
    const selfOpenSlots: HrSelfShiftOpenSlotListResult = {
      employeeId: EMP_1_ID,
      legalEntityId: LE_ID,
      departmentId: null,
      weekStart: WEEK_START,
      weekEnd: WEEK_END,
      slots: [
        {
          id: SLOT_1_ID,
          legalEntityId: LE_ID,
          departmentId: null,
          departmentName: null,
          workLocationId: LOC_Q7_ID,
          workLocationCode: 'CN_Q7',
          workLocationName: 'Cửa hàng Quận 7',
          crossBranchAllowed: true,
          isCrossBranch: true,
          shiftTemplateId: TPL_MORNING_ID,
          shiftCode: 'CA_SANG',
          shiftName: 'Ca sáng',
          startMinute: 480,
          endMinute: 960,
          breakMinutes: 60,
          crossesMidnight: false,
          workDate: addDaysLocal(WEEK_START, 1),
          slotsNeeded: 2,
          remainingSlots: 1,
          status: 'open',
          note: null,
          claimId: null,
          claimStatus: null,
          claimNote: null,
          eligible: true,
          ineligibleReason: null,
          otCapWarnings: [SAMPLE_OT_WARNINGS[1]!],
        },
      ],
    };

    testState.queryClient.setQueryData(['hr', 'self', 'shifts', 'list', { weekStart: WEEK_START }], selfShifts);
    testState.queryClient.setQueryData(
      ['hr', 'self', 'shifts', 'openSlots', 'list', { weekStart: WEEK_START }],
      selfOpenSlots,
    );

    const html = wrap(<HrSelfShiftsCard />, 'vi');
    expect(html).toContain(`data-testid="hr-my-shift-branch-${ASSIGN_1_ID}"`);
    expect(html).toContain('CN_Q1 - Cửa hàng Quận 1');
    expect(html).toContain(`data-testid="hr-my-open-slot-branch-${SLOT_1_ID}"`);
    expect(html).toContain('CN_Q7 - Cửa hàng Quận 7');
    expect(html).toContain(`data-testid="hr-my-open-slot-cross-branch-${SLOT_1_ID}"`);
    expect(html).toContain('Liên chi nhánh');
    expect(html).toContain(`data-testid="hr-my-open-slot-ot-warnings-${SLOT_1_ID}"`);
  });

  it('renders branch and floater metrics in HrShiftScheduleAiPanel without any coworker chat button', () => {
    const aiResult: HrShiftScheduleAiResult = {
      status: 'off',
      usedAi: false,
      tainted: true,
      legalEntityId: LE_ID,
      weekStart: WEEK_START,
      weekEnd: WEEK_END,
      summary: 'Có 2 khung ca thiếu nhân sự tại CN_Q1.',
      highlights: ['E1 sẵn sàng hỗ trợ liên chi nhánh'],
      nextActions: ['Mở ca bù thiếu liên chi nhánh'],
      deterministicSummary: 'Có 2 khung ca thiếu nhân sự tại CN_Q1.',
      counts: {
        weekStart: WEEK_START,
        weekEnd: WEEK_END,
        totalEmployees: 1,
        totalMatchingEmployees: 1,
        totalAssignments: 5,
        draftCount: 1,
        publishedCount: 4,
        openSlotsCount: 1,
        unfilledSlotsCount: 1,
        pendingOpenClaimsCount: 0,
        restConflictCount: 0,
        nightShiftCount: 0,
        nightImbalanceCount: 0,
        nearOtCapCount: 0,
        exceedsOtCapCount: 0,
        understaffedGapsCount: 2,
        criticalUnderstaffedGapsCount: 1,
        crossBranchFloaterCount: 1,
      },
      employees: [
        {
          alias: 'E1',
          employeeId: EMP_2_ID,
          displayName: 'Lê Bình',
          departmentName: 'Vận hành',
          shiftCount: 3,
          draftCount: 0,
          nightShiftCount: 0,
          restConflictCount: 0,
          annualOtHoursUsed: 40,
          annualOtLimitHours: 200,
          otCapPercent: 20,
          nearOtCap: false,
          exceedsOtCap: false,
          shiftCodes: ['CA_SANG'],
          dates: [WEEK_START],
          isCrossBranchFloater: true,
        },
      ],
      openSlots: [],
      totalCount: 1,
    };

    const html = wrap(
      <HrShiftScheduleAiPanel
        legalEntityId={LE_ID}
        weekStart={WEEK_START}
        workLocationId={LOC_Q1_ID}
        workLocationName="CN_Q1 - Cửa hàng Quận 1"
        initialResultOverride={aiResult}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="hr-shift-schedule-ai-branch-badge"');
    expect(html).toContain('CN_Q1 - Cửa hàng Quận 1');
    expect(html).toContain('Khung ca thiếu người');
    expect(html).toContain('Hỗ trợ liên chi nhánh');
    expect(html).toContain('Hỗ trợ chi nhánh');
    expect(html).not.toContain('Hỏi Ly');
  });

  it('routes shift-understaffed and overtime-cap-risk VyTasksRail watches to validated internal HR paths', () => {
    const understaffedAdmin: HrActionFeedItem = {
      id: 'shift-understaffed',
      category: 'shift_understaffed',
      bucket: 'within_7d',
      count: 2,
      dueDate: WEEK_START,
      daysRemaining: 1,
      href: '/hr/attendance',
      tabHint: 'shifts',
      severity: 'critical',
    };
    const otCapOverdue: HrActionFeedItem = {
      id: 'overtime-cap-risk',
      category: 'overtime_cap_risk',
      bucket: 'overdue',
      count: 1,
      dueDate: WEEK_START,
      daysRemaining: 0,
      href: '/hr/attendance',
      tabHint: 'overtime',
      severity: 'critical',
    };
    const otCapAttention: HrActionFeedItem = {
      ...otCapOverdue,
      bucket: 'attention',
      severity: 'warn',
    };

    expect(hrWatchStatus(understaffedAdmin)).toBe('needsInput');
    expect(hrWatchStatus(otCapOverdue)).toBe('needsInput');
    expect(hrWatchStatus(otCapAttention)).toBe('tracking');
    expect(hrWatchHref(understaffedAdmin)).toBe('/hr/attendance?tab=shifts');
    expect(hrWatchHref(otCapOverdue)).toBe('/hr/attendance');
    expect(safeHrHref('/hr/attendance?tab=shifts')).toBe('/hr/attendance?tab=shifts');

    const tasks = hrWatchesToTasks([understaffedAdmin, otCapOverdue], {
      ownerName: 'Ly',
      title: (id) => viMessages.hrEmployees.actionFeed.items[id],
      count: (c) => `${c} mục`,
      due: (d) => `Hạn ${d}`,
      noDue: 'Không có hạn',
      sourceType: 'Nhân sự',
      openStep: 'Mở màn hình Nhân sự',
    });
    expect(tasks).toHaveLength(2);
    expect(tasks[0]?.href).toBe('/hr/attendance?tab=shifts');
    expect(tasks[1]?.href).toBe('/hr/attendance');
  });
});
