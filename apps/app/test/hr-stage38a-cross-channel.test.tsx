// SPDX-License-Identifier: AGPL-3.0-only
// Stage 38A S38A-5 (#9865): Cross-channel Web regression suite covering:
//   - Zero-setup single-location defaults (0 branches hides branch filters, gap cards, and branch summary)
//   - Vy-only Q&A compliance across every Stage 38A Web component (zero "Hoi Ly" / "Ask Ly" buttons or coworker chat drawers)
//   - VyTasksRail watch routing for shift-understaffed and overtime-cap-risk (1-click validated internal navigation + viewer empty state)
//   - Salary-free branch manager vs owner/admin VND labor cost isolation on HrBranchSummaryCard
//   - Art. 107 OT cap warning banner coverage and strict vi/en i18n key + placeholder parity
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  vietnamToday,
  type HrActionFeedItem,
  type HrBranchSummaryResult,
  type HrOtCapWarning,
  type HrShiftCoverageBranchGapsResult,
  type HrShiftRosterResult,
  type HrShiftScheduleAiResult,
  type HrShiftSwapListResult,
  type HrWorkLocationListResult,
  type HrWorkplaceGeofenceView,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const LE_ID = '00000000-0000-7000-8000-000000008801';
const LOC_Q1_ID = '00000000-0000-7000-8000-000000008811';
const LOC_Q7_ID = '00000000-0000-7000-8000-000000008812';
const TPL_MORNING_ID = '00000000-0000-7000-8000-000000008821';
const EMP_1_ID = '00000000-0000-7000-8000-000000008831';
const ASSIGN_1_ID = '00000000-0000-7000-8000-000000008841';
const GEO_1_ID = '00000000-0000-7000-8000-000000008851';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['kernel', 'finance', 'hr'] as string[],
  search: {} as Record<string, unknown>,
  desktop: true,
  canUseVy: true,
  navigated: [] as Array<{ to?: string; href?: string; params?: Record<string, string>; search?: unknown }>,
  hrActionFeed: { items: [] as HrActionFeedItem[] } as { items: HrActionFeedItem[] } | null,
  tasksList: [] as Array<{ id: string; title: string; status: string; createdAt?: string }>,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'hoa-mai' }),
    useSearch: () => state.search,
    useNavigate: () => (opts: { to?: string; href?: string; params?: Record<string, string>; search?: unknown }) => {
      state.navigated.push(opts);
    },
    Link: ({
      children,
      to,
      params,
      search,
      hash,
      className,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
      hash?: string;
      className?: string;
      [k: string]: unknown;
    }) => {
      const base = to.replace(/\$(\w+)/g, (_m, name: string) => params?.[name] ?? '');
      const entries = search ? Object.entries(search).filter(([, v]) => v !== undefined && v !== '') : [];
      const query = entries.length > 0 ? `?${new URLSearchParams(entries).toString()}` : '';
      return createElement('a', { href: `${base}${query}${hash ? `#${hash}` : ''}`, className, ...rest }, children);
    },
  };
});

vi.mock('../src/lib/media.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/media.ts')>();
  return {
    ...actual,
    useMediaQuery: (query: string) => (query === '(min-width: 64rem)' ? state.desktop : actual.useMediaQuery(query)),
  };
});

vi.mock('../src/lib/permissions.ts', () => ({
  useOrgPermissions: () => ({ orgDetail: { isSuccess: true }, canUseVy: state.canUseVy }),
}));

vi.mock('../src/lib/org-modules.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  installedModules: () => state.modules,
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules, mailEnabled: true }),
}));

vi.mock('../src/lib/http-fetch.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/http-fetch.ts')>();
  return {
    ...actual,
    getCurrentOrg: () => 'hoa-mai',
  };
});

vi.mock('../src/lib/coworker-chat.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/coworker-chat.ts')>();
  return {
    ...actual,
    listCoworkers: vi.fn(async () => ({
      enabled: true,
      coworkers: [
        {
          id: 'ent-gm',
          coworkerKey: 'gm' as const,
          status: 'active' as const,
          externalAgentId: 'ext-gm',
          externalGrantId: 'grant-gm',
          updatedAt: '2026-12-18T00:00:00Z',
          updatedBy: null,
        },
      ],
    })),
    listThreads: vi.fn(async () => ({ threads: [] })),
    listEvents: vi.fn(async () => ({ events: [] })),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => {
            const queryKey = options?.input === undefined ? path : [...path, options.input];
            return {
              queryKey,
              queryFn: () => {
                const key = path.join('.');
                if (key === 'me.get') {
                  return Promise.resolve({ orgs: [{ slug: 'hoa-mai', orgId: 'org-hoa-mai' }] });
                }
                if (key === 'ai.meter') {
                  return Promise.resolve({
                    aiOn: true,
                    percent: 15,
                    state: 'ok',
                    scope: 'org',
                    resetAt: '2026-12-31T00:00:00Z',
                  });
                }
                if (key === 'chart.get') return Promise.resolve({ agents: [] });
                if (key === 'chart.templates') return Promise.resolve([]);
                if (key === 'tasks.list') return Promise.resolve(state.tasksList);
                if (key === 'today.list') return Promise.resolve({ items: [] });
                if (key === 'hr.today.actionFeed') {
                  if (state.hrActionFeed === null) return Promise.reject(new Error('FORBIDDEN'));
                  return Promise.resolve(state.hrActionFeed);
                }
                const cached = state.qc.getQueryData(queryKey);
                if (cached !== undefined) return Promise.resolve(cached);
                return new Promise(() => undefined);
              },
            };
          };
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    getCurrentOrg: () => 'hoa-mai',
    queryClient: state.qc,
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
const { HrShiftScheduleAiPanel } = await import('../src/components/hr-shift-schedule-ai-panel.tsx');
const { HrShiftsPanel, addDaysLocal, mondayOfWeekLocal } = await import('../src/components/hr-shifts-panel.tsx');
const { VyWorkspacePage } = await import('../src/routes/vy-workspace.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { hrWatchHref, hrWatchStatus, hrWatchesToTasks, safeHrHref } = await import('../src/lib/vy-hr-watches.ts');

const WEEK_START = mondayOfWeekLocal(vietnamToday(new Date()));
const WEEK_END = addDaysLocal(WEEK_START, 6);
const APP_ROOT = join(import.meta.dirname, '..');

function renderStatic(ui: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

function collectLeafStrings(obj: unknown, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  if (typeof obj === 'string') {
    out.set(prefix, obj);
    return out;
  }
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      const next = prefix ? `${prefix}.${k}` : k;
      for (const [subK, subV] of collectLeafStrings(v, next)) {
        out.set(subK, subV);
      }
    }
  }
  return out;
}

function extractPlaceholders(text: string): string[] {
  return [...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!))].sort();
}

function buildBranchSummaryFixture(includesLaborCost: boolean): HrBranchSummaryResult {
  const laborCostQ1 = {
    estimatedNormalCostVnd: '18500000',
    estimatedOvertimeCostVnd: '3200000',
    estimatedTotalLaborCostVnd: '21700000',
    overtimeMultiplierRules: [
      {
        dayType: 'weekday' as const,
        multiplierPercent: 150,
        ruleId: 'overtime_multiples.normal_day',
        status: 'commentary' as const,
      },
    ],
    employeesWithWageRateCount: 8,
    employeesMissingWageRateCount: 0,
  };
  const laborCostQ7 = {
    estimatedNormalCostVnd: '11500000',
    estimatedOvertimeCostVnd: '1800000',
    estimatedTotalLaborCostVnd: '13300000',
    overtimeMultiplierRules: [
      {
        dayType: 'weekday' as const,
        multiplierPercent: 150,
        ruleId: 'overtime_multiples.normal_day',
        status: 'commentary' as const,
      },
    ],
    employeesWithWageRateCount: 5,
    employeesMissingWageRateCount: 0,
  };
  const laborCostTotals = {
    estimatedNormalCostVnd: '30000000',
    estimatedOvertimeCostVnd: '5000000',
    estimatedTotalLaborCostVnd: '35000000',
    overtimeMultiplierRules: [
      {
        dayType: 'weekday' as const,
        multiplierPercent: 150,
        ruleId: 'overtime_multiples.normal_day',
        status: 'commentary' as const,
      },
    ],
    employeesWithWageRateCount: 13,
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
        workLocationCode: 'CN-Q1',
        workLocationName: 'Cửa hàng Quận 1',
        managerUserId: null,
        scheduledShifts: 18,
        targetHeadcountTotal: 21,
        coveragePercent: 85.7,
        understaffedCount: 2,
        criticalUnderstaffedCount: 1,
        workedHours: '142.50',
        lateCount: 2,
        earlyLeaveCount: 0,
        missingCheckoutCount: 1,
        outOfZoneCount: 1,
        overtimeHours: '12.00',
        otCapAlertCount: 1,
        floaterHoursLent: '4.00',
        floaterHoursBorrowed: '8.00',
        ...(includesLaborCost ? { laborCost: laborCostQ1 } : {}),
      },
      {
        workLocationId: LOC_Q7_ID,
        workLocationCode: 'CN-Q7',
        workLocationName: 'Cửa hàng Quận 7',
        managerUserId: null,
        scheduledShifts: 14,
        targetHeadcountTotal: 14,
        coveragePercent: 100,
        understaffedCount: 0,
        criticalUnderstaffedCount: 0,
        workedHours: '112.00',
        lateCount: 0,
        earlyLeaveCount: 0,
        missingCheckoutCount: 0,
        outOfZoneCount: 0,
        overtimeHours: '6.00',
        otCapAlertCount: 0,
        floaterHoursLent: '8.00',
        floaterHoursBorrowed: '4.00',
        ...(includesLaborCost ? { laborCost: laborCostQ7 } : {}),
      },
    ],
    totals: {
      scheduledShifts: 32,
      targetHeadcountTotal: 35,
      coveragePercent: 91.4,
      understaffedCount: 2,
      criticalUnderstaffedCount: 1,
      workedHours: '254.50',
      lateCount: 2,
      earlyLeaveCount: 0,
      missingCheckoutCount: 1,
      outOfZoneCount: 1,
      overtimeHours: '18.00',
      otCapAlertCount: 1,
      floaterHoursLent: '12.00',
      floaterHoursBorrowed: '12.00',
      ...(includesLaborCost ? { laborCost: laborCostTotals } : {}),
    },
  };
}

function buildZeroBranchRoster(): HrShiftRosterResult {
  return {
    legalEntityId: LE_ID,
    weekStart: WEEK_START,
    weekEnd: WEEK_END,
    canManageOrgRoster: true,
    manageableDepartmentIds: [],
    manageableLocationIds: [],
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
        updatedAt: '2026-12-18T00:00:00Z',
      },
    ],
    employees: [{ id: EMP_1_ID, displayName: 'Nguyễn Văn An', departmentId: null, departmentName: null }],
    assignments: [
      {
        id: ASSIGN_1_ID,
        legalEntityId: LE_ID,
        employeeId: EMP_1_ID,
        employeeName: 'Nguyễn Văn An',
        departmentId: null,
        departmentName: null,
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
        publishedAt: '2026-12-18T00:00:00Z',
        updatedAt: '2026-12-18T00:00:00Z',
      },
    ],
    draftCount: 0,
    publishedCount: 1,
    pendingSwapsCount: 0,
  };
}

describe('HR Stage 38A S38A-5 Web cross-channel verification (#9865)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.modules = ['kernel', 'finance', 'hr'];
    state.search = {};
    state.desktop = true;
    state.canUseVy = true;
    state.navigated = [];
    state.hrActionFeed = { items: [] };
    state.tasksList = [];
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    state.qc.clear();
    setActiveLocale('vi');
  });

  it('preserves zero-setup single-location behavior when 0 work locations are configured', () => {
    const emptyLocations: HrWorkLocationListResult = { legalEntityId: LE_ID, locations: [] };
    const emptyGaps: HrShiftCoverageBranchGapsResult = {
      legalEntityId: LE_ID,
      dateFrom: WEEK_START,
      dateTo: WEEK_END,
      criticalCount: 0,
      warnCount: 0,
      totalGaps: 0,
      manageableLocationIds: [],
      gaps: [],
    };
    const emptySwaps: HrShiftSwapListResult = { legalEntityId: LE_ID, swaps: [] };

    state.qc.setQueryData(['hr', 'workLocations', 'list', { legalEntityId: LE_ID, includeArchived: false }], emptyLocations);
    state.qc.setQueryData(['hr', 'shifts', 'roster', 'get', { legalEntityId: LE_ID, weekStart: WEEK_START }], buildZeroBranchRoster());
    state.qc.setQueryData(
      ['hr', 'shifts', 'coverage', 'branchGaps', { legalEntityId: LE_ID, weekStart: WEEK_START, includeCandidates: true }],
      emptyGaps,
    );
    state.qc.setQueryData(['hr', 'shifts', 'swaps', 'list', { legalEntityId: LE_ID }], emptySwaps);

    const shiftsHtml = renderStatic(<HrShiftsPanel legalEntityId={LE_ID} canManageOrgRoster={true} />, 'vi');
    expect(shiftsHtml).not.toContain('data-testid="hr-shifts-branch-filter-bar"');
    expect(shiftsHtml).not.toContain('data-testid="hr-shifts-branch-gaps-card"');
    expect(shiftsHtml).not.toContain('data-testid="hr-branch-summary-card"');
    expect(shiftsHtml).toContain('data-testid="hr-shifts-add-branch-btn"');

    const sampleGeofence: HrWorkplaceGeofenceView = {
      id: GEO_1_ID,
      legalEntityId: LE_ID,
      workLocationId: null,
      name: 'Văn phòng chính',
      latitude: '10.7769',
      longitude: '106.7009',
      radiusMeters: 100,
      wifiBssid: null,
      wifiSsid: null,
      enforcementMode: 'advisory',
      requireOnCheckout: false,
      enabled: true,
      updatedAt: '2026-12-18T00:00:00Z',
    };
    const geoHtml = renderStatic(
      <HrGeofencePanel
        legalEntityId={LE_ID}
        geofences={[sampleGeofence]}
        workLocations={[]}
        onChanged={async () => undefined}
      />,
      'vi',
    );
    expect(geoHtml).not.toContain('data-testid="hr-attendance-geofence-branch"');
    expect(geoHtml).not.toContain(`data-testid="hr-attendance-geofence-branch-badge-${GEO_1_ID}"`);

    // Positive control: when workLocations is populated and geofence is linked, branch badge renders
    const geoLinkedHtml = renderStatic(
      <HrGeofencePanel
        legalEntityId={LE_ID}
        geofences={[{ ...sampleGeofence, workLocationId: LOC_Q1_ID }]}
        workLocations={[
          {
            id: LOC_Q1_ID,
            legalEntityId: LE_ID,
            code: 'CN-Q1',
            name: 'Cửa hàng Quận 1',
            address: null,
            managerUserId: null,
            managerName: null,
            archivedAt: null,
            createdAt: '2026-12-18T00:00:00Z',
            updatedAt: '2026-12-18T00:00:00Z',
          },
        ]}
        onChanged={async () => undefined}
      />,
      'vi',
    );
    expect(geoLinkedHtml).toContain(`data-testid="hr-attendance-geofence-branch-badge-${GEO_1_ID}"`);
  });

  it('enforces Vy-only Q&A compliance across all Stage 38A Web components and AI-off Ly schedule panel', () => {
    const stage38aFiles = [
      'src/components/hr-branch-summary-card.tsx',
      'src/components/hr-ot-cap-warnings-banner.tsx',
      'src/components/hr-work-locations-drawer.tsx',
      'src/components/hr-shifts-panel.tsx',
      'src/components/hr-self-shifts-card.tsx',
      'src/components/hr-shift-schedule-ai-panel.tsx',
      'src/components/hr-geofence-panel.tsx',
      'src/components/hr-stage5b-queues.tsx',
      'src/routes/hr-attendance.tsx',
      'src/lib/vy-hr-watches.ts',
    ];
    for (const rel of stage38aFiles) {
      const src = readFileSync(join(APP_ROOT, rel), 'utf8');
      expect(src, `${rel} forbidden coworker chat framing`).not.toMatch(
        /Hỏi Ly|Ask Ly|Cộng sự nhân sự Ly|HR coworker Ly|trợ lý Ly|assistant Ly|chatbot/i,
      );
      expect(src, `${rel} must not contain Unicode em/en dashes`).not.toMatch(/[\u2014\u2013]/);
    }

    const aiOffResult: HrShiftScheduleAiResult = {
      status: 'off',
      usedAi: false,
      tainted: true,
      legalEntityId: LE_ID,
      weekStart: WEEK_START,
      weekEnd: WEEK_END,
      summary: 'Deterministic AI-off check: 3 understaffed gaps, 2 cross-branch floaters.',
      highlights: ['1 critical gap at CN-Q1 requires human manager approval.'],
      nextActions: ['Open cross-branch floater slot for CN-Q1.'],
      deterministicSummary: 'Deterministic AI-off check: 3 understaffed gaps, 2 cross-branch floaters.',
      counts: {
        weekStart: WEEK_START,
        weekEnd: WEEK_END,
        totalEmployees: 4,
        totalMatchingEmployees: 4,
        totalAssignments: 10,
        draftCount: 2,
        publishedCount: 8,
        openSlotsCount: 2,
        unfilledSlotsCount: 2,
        pendingOpenClaimsCount: 1,
        restConflictCount: 1,
        nightShiftCount: 2,
        nightImbalanceCount: 0,
        nearOtCapCount: 1,
        exceedsOtCapCount: 1,
        understaffedGapsCount: 3,
        criticalUnderstaffedGapsCount: 1,
        crossBranchFloaterCount: 2,
      },
      employees: [
        {
          alias: 'E1',
          employeeId: EMP_1_ID,
          displayName: null,
          departmentName: null,
          shiftCount: 4,
          draftCount: 1,
          nightShiftCount: 0,
          restConflictCount: 0,
          annualOtHoursUsed: 170,
          annualOtLimitHours: 200,
          otCapPercent: 85,
          nearOtCap: true,
          exceedsOtCap: false,
          shiftCodes: ['CA_SANG'],
          dates: [WEEK_START],
          isCrossBranchFloater: true,
        },
      ],
      openSlots: [
        {
          workDate: WEEK_START,
          shiftCode: 'CA_SANG',
          slotsNeeded: 2,
          remainingSlots: 1,
          pendingClaimsCount: 1,
          crossBranchAllowed: true,
        },
      ],
      totalCount: 4,
    };

    for (const locale of ['vi', 'en'] as const) {
      const html = renderStatic(
        <HrShiftScheduleAiPanel
          legalEntityId={LE_ID}
          weekStart={WEEK_START}
          workLocationId={LOC_Q1_ID}
          workLocationName="Cửa hàng Quận 1"
          initialResultOverride={aiOffResult}
        />,
        locale,
      );
      expect(html).toContain('data-testid="hr-shift-schedule-ai-branch-badge"');
      expect(html).not.toMatch(/Hỏi Ly|Ask Ly|Cộng sự nhân sự Ly|HR coworker Ly|trợ lý Ly|chatbot/i);
    }
  });

  it('routes shift-understaffed and overtime-cap-risk watches in VyTasksRail 1-click and hides watches from viewers', async () => {
    const shiftWatch: HrActionFeedItem = {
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
    const otWatch: HrActionFeedItem = {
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

    expect(hrWatchStatus(shiftWatch)).toBe('needsInput');
    expect(hrWatchStatus(otWatch)).toBe('needsInput');
    expect(hrWatchStatus({ category: 'shift_understaffed', bucket: 'attention' })).toBe('tracking');
    expect(hrWatchHref(shiftWatch)).toBe('/hr/attendance?tab=shifts');
    expect(hrWatchHref(otWatch)).toBe('/hr/attendance');
    expect(safeHrHref('//evil.example/hr/attendance')).toBeNull();
    expect(safeHrHref('/hr/../settings')).toBeNull();
    expect(safeHrHref('javascript:alert(1)')).toBeNull();

    const mapped = hrWatchesToTasks([shiftWatch, otWatch], {
      ownerName: 'Ly',
      title: (id) => id,
      count: (n) => `${n}`,
      due: (d) => d,
      noDue: 'No due date',
      sourceType: 'HR',
      openStep: 'Open HR',
    });
    expect(mapped.map((t) => ({ id: t.id, owner: t.owner, status: t.status, href: t.href }))).toEqual([
      { id: 'hr-watch:shift-understaffed', owner: 'Ly', status: 'needsInput', href: '/hr/attendance?tab=shifts' },
      { id: 'hr-watch:overtime-cap-risk', owner: 'Ly', status: 'needsInput', href: '/hr/attendance' },
    ]);

    // Interactive VyWorkspacePage 1-click navigation check
    state.hrActionFeed = { items: [shiftWatch, otWatch] };
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <VyWorkspacePage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    for (let i = 0; i < 30; i += 1) {
      if (container.querySelectorAll('[data-testid="vy-rail-hr-watch"]').length === 2) break;
      await act(async () => {
        await Promise.resolve();
      });
    }

    const watchButtons = container.querySelectorAll('[data-testid="vy-rail-hr-watch"]');
    expect(watchButtons).toHaveLength(2);
    expect(container.textContent).not.toContain('Ly chuẩn bị');

    await act(async () => {
      watchButtons[0]!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      watchButtons[1]!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(state.navigated).toEqual([
      { href: '/hoa-mai/hr/attendance?tab=shifts' },
      { href: '/hoa-mai/hr/attendance' },
    ]);

    // Viewer fails closed on hr.today.actionFeed -> empty rail
    await domHarness.teardownScopedDom();
    state.qc.clear();
    state.navigated = [];
    state.canUseVy = false;
    state.hrActionFeed = null;

    const bodyViewer = domHarness.installScopedDom();
    const containerViewer = new FakeDomNode(1, 'div');
    bodyViewer.appendChild(containerViewer);
    const rootViewer = createRoot(containerViewer as unknown as Element);
    domHarness.setMountedRoot(rootViewer);

    await act(async () => {
      rootViewer.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <VyWorkspacePage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    for (let i = 0; i < 30; i += 1) {
      if (containerViewer.querySelector('[data-testid="coworker-chat-status"]') !== null) break;
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(containerViewer.querySelector('[data-testid="coworker-chat-status"]')).not.toBeNull();
    expect(containerViewer.querySelectorAll('[data-testid="vy-rail-hr-watch"]')).toHaveLength(0);
  });

  it('strictly isolates VND labor cost on HrBranchSummaryCard for owner/admin only and strips all VND for branch managers', () => {
    const ownerPayload = buildBranchSummaryFixture(true);
    const managerPayload = buildBranchSummaryFixture(false);

    for (const locale of ['vi', 'en'] as const) {
      const msgs = locale === 'vi' ? viMessages : enMessages;

      // Defense in depth: even if a forged payload with laborCost reached a branch manager view,
      // isOwnerOrAdmin={false} MUST render ZERO VND figures or labor cost columns.
      for (const payload of [managerPayload, ownerPayload]) {
        const mgrHtml = renderStatic(
          <HrBranchSummaryCard
            legalEntityId={LE_ID}
            weekStart={WEEK_START}
            isOwnerOrAdmin={false}
            initialSummaryOverride={payload}
          />,
          locale,
        );
        expect(mgrHtml).toContain('data-testid="hr-branch-summary-card"');
        expect(mgrHtml).toContain(`data-testid="hr-branch-summary-row-${LOC_Q1_ID}"`);
        expect(mgrHtml).toContain(`data-testid="hr-branch-summary-row-${LOC_Q7_ID}"`);
        expect(mgrHtml).toContain('data-testid="hr-branch-summary-totals-row"');
        expect(mgrHtml).not.toContain(`data-testid="hr-branch-summary-cost-${LOC_Q1_ID}"`);
        expect(mgrHtml).not.toContain(`data-testid="hr-branch-summary-cost-${LOC_Q7_ID}"`);
        expect(mgrHtml).not.toContain('data-testid="hr-branch-summary-totals-cost"');
        expect(mgrHtml).not.toContain('data-testid="hr-branch-summary-cost-note"');
        expect(mgrHtml).not.toContain(msgs.hrAttendance.shifts.branchSummary.colEstimatedLaborCost);
        expect(mgrHtml).not.toMatch(
          /21[.,]700[.,]000|18[.,]500[.,]000|3[.,]200[.,]000|13[.,]300[.,]000|35[.,]000[.,]000|21700000|18500000|35000000/,
        );
      }

      // Owner/admin sees VND labor cost column + Art. 98 commentary note
      const ownerHtml = renderStatic(
        <HrBranchSummaryCard
          legalEntityId={LE_ID}
          weekStart={WEEK_START}
          isOwnerOrAdmin={true}
          initialSummaryOverride={ownerPayload}
        />,
        locale,
      );
      expect(ownerHtml).toContain(`data-testid="hr-branch-summary-cost-${LOC_Q1_ID}"`);
      expect(ownerHtml).toContain(`data-testid="hr-branch-summary-cost-${LOC_Q7_ID}"`);
      expect(ownerHtml).toContain('data-testid="hr-branch-summary-totals-cost"');
      expect(ownerHtml).toContain('data-testid="hr-branch-summary-cost-note"');
      expect(ownerHtml).toContain(msgs.hrAttendance.shifts.branchSummary.colEstimatedLaborCost);
      expect(ownerHtml).toMatch(/21[.,]700[.,]000/);
      expect(ownerHtml).toMatch(/35[.,]000[.,]000/);
    }
  });

  it('renders all 5 Labor Code Art. 107 OT cap warning codes and verifies strict vi/en i18n parity for Stage 38A keys', () => {
    const allWarnings: readonly HrOtCapWarning[] = [
      { code: 'daily_combined_12h_exceeded', severity: 'critical', actualHours: '13.00', limitHours: '12.00', percentOfCap: 108.3, ruleRef: 'BLLD 2019 Art. 107(2)(b)' },
      { code: 'monthly_ot_near_cap', severity: 'warn', actualHours: '34.00', limitHours: '40.00', percentOfCap: 85, ruleRef: 'BLLD 2019 Art. 107(2)(b)' },
      { code: 'monthly_ot_exceeded', severity: 'critical', actualHours: '42.00', limitHours: '40.00', percentOfCap: 105, ruleRef: 'BLLD 2019 Art. 107(2)(b)' },
      { code: 'annual_ot_near_cap', severity: 'warn', actualHours: '170.00', limitHours: '200.00', percentOfCap: 85, ruleRef: 'BLLD 2019 Art. 107(2)(c)/(3)' },
      { code: 'annual_ot_exceeded', severity: 'critical', actualHours: '205.00', limitHours: '200.00', percentOfCap: 102.5, ruleRef: 'BLLD 2019 Art. 107(2)(c)/(3)' },
    ];

    for (const locale of ['vi', 'en'] as const) {
      const critHtml = renderStatic(<HrOtCapWarningsBanner warnings={allWarnings} />, locale);
      expect(critHtml).toContain('role="alert"');
      expect(critHtml).toContain('data-severity="critical"');
      for (const w of allWarnings) {
        expect(critHtml).toContain(`data-testid="hr-ot-cap-warnings-banner-item-${w.code}"`);
      }

      const warnOnlyHtml = renderStatic(<HrOtCapWarningsBanner warnings={[allWarnings[1]!]} />, locale);
      expect(warnOnlyHtml).toContain('role="status"');
      expect(warnOnlyHtml).toContain('data-severity="warn"');
    }

    // Strict vi/en i18n parity across all Stage 38A message groups
    const groups: ReadonlyArray<{ name: string; viObj: unknown; enObj: unknown }> = [
      { name: 'hrAttendance.shifts.branches', viObj: viMessages.hrAttendance.shifts.branches, enObj: enMessages.hrAttendance.shifts.branches },
      { name: 'hrAttendance.shifts.branchGaps', viObj: viMessages.hrAttendance.shifts.branchGaps, enObj: enMessages.hrAttendance.shifts.branchGaps },
      { name: 'hrAttendance.shifts.branchDrawer', viObj: viMessages.hrAttendance.shifts.branchDrawer, enObj: enMessages.hrAttendance.shifts.branchDrawer },
      { name: 'hrAttendance.shifts.branchSummary', viObj: viMessages.hrAttendance.shifts.branchSummary, enObj: enMessages.hrAttendance.shifts.branchSummary },
      { name: 'hrAttendance.shifts.otCapWarnings', viObj: viMessages.hrAttendance.shifts.otCapWarnings, enObj: enMessages.hrAttendance.shifts.otCapWarnings },
      { name: 'hrAttendance.shifts.scheduleAi', viObj: viMessages.hrAttendance.shifts.scheduleAi, enObj: enMessages.hrAttendance.shifts.scheduleAi },
      { name: 'hrAttendance.geofence', viObj: viMessages.hrAttendance.geofence, enObj: enMessages.hrAttendance.geofence },
      { name: 'hrMy.shifts', viObj: viMessages.hrMy.shifts, enObj: enMessages.hrMy.shifts },
      {
        name: 'hrEmployees.actionFeed.items.stage38a',
        viObj: {
          'shift-understaffed': viMessages.hrEmployees.actionFeed.items['shift-understaffed'],
          'overtime-cap-risk': viMessages.hrEmployees.actionFeed.items['overtime-cap-risk'],
        },
        enObj: {
          'shift-understaffed': enMessages.hrEmployees.actionFeed.items['shift-understaffed'],
          'overtime-cap-risk': enMessages.hrEmployees.actionFeed.items['overtime-cap-risk'],
        },
      },
    ];

    for (const g of groups) {
      const viMap = collectLeafStrings(g.viObj);
      const enMap = collectLeafStrings(g.enObj);
      expect([...viMap.keys()].sort(), `${g.name} key parity`).toEqual([...enMap.keys()].sort());
      for (const [key, viVal] of viMap.entries()) {
        const enVal = enMap.get(key)!;
        expect(viVal.trim().length, `${g.name}.${key} vi non-empty`).toBeGreaterThan(0);
        expect(enVal.trim().length, `${g.name}.${key} en non-empty`).toBeGreaterThan(0);
        expect(extractPlaceholders(viVal), `${g.name}.${key} placeholder parity`).toEqual(extractPlaceholders(enVal));
        expect(viVal, `${g.name}.${key} vi no em/en dash`).not.toMatch(/[\u2014\u2013]/);
        expect(enVal, `${g.name}.${key} en no em/en dash`).not.toMatch(/[\u2014\u2013]/);
        expect(viVal, `${g.name}.${key} vi no chatbot/Hoi Ly`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|chatbot/i);
        expect(enVal, `${g.name}.${key} en no chatbot/Ask Ly`).not.toMatch(/Hỏi Ly|Ask Ly|assistant Ly|chatbot/i);
      }
    }
  });
});
