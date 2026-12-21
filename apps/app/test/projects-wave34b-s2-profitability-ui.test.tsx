// SPDX-License-Identifier: AGPL-3.0-only
// Wave 34B Slice 2 (#10648): Unit, SSR, and mounted DOM tests for:
//   - VN date window presets & validation (<= 366d profitability, <= 90d utilization)
//   - decimal.js sorting & filtering across Client & Project rollups
//   - Stacked utilization bar geometry & overload clamping
//   - Formula-safe UTF-8 BOM CSV exports (neutralizing leading whitespace + formula prefixes)
//   - ProjectProfitabilityView: per-currency KPI strips, Client/Project toggle, project links,
//     utilization stacked bars + HR leave badges + HR unavailable hint, advisorSlot, RBAC views,
//     org-switch epoch guard, and VI/EN i18n parity with zero em/en dashes.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  ProjectPortfolioProfitabilityResult,
  ProjectPortfolioUtilizationResult,
} from '@ludy/kernel-contract';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { CSV_UTF8_BOM } from '../src/lib/project-csv-export.ts';
import {
  buildClientsProfitabilityCsv,
  buildProjectsProfitabilityCsv,
  buildUtilizationCsv,
  computeUtilizationBarSegments,
  filterProfitabilityClients,
  filterProfitabilityProjects,
  resolveProfitabilityDateWindow,
  resolveUtilizationDateWindow,
  sortProfitabilityClients,
  sortProfitabilityProjects,
  type ProfitabilityCsvLabels,
  type UtilizationCsvLabels,
} from '../src/lib/project-profitability.ts';
import { createScopedDomHarness, FakeDomNode } from './fake-dom.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const rpcState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  currentOrg: 'org-alpha' as string | null,
  profByOrg: new Map<string, ProjectPortfolioProfitabilityResult>(),
  utilByOrg: new Map<string, ProjectPortfolioUtilizationResult>(),
  profCalls: [] as Array<{ org: string | null; input: unknown }>,
  utilCalls: [] as Array<{ org: string | null; input: unknown }>,
}));

vi.mock('../src/lib/http-fetch.ts', () => ({
  getCurrentOrg: () => rpcState.currentOrg,
  setCurrentOrg: (slug: string | null) => {
    rpcState.currentOrg = slug;
  },
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children?: ReactNode;
    [key: string]: unknown;
  }) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, v);
      }
    }
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: rpcState.currentOrg ?? 'org-alpha' }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcState.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  const makeProxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop: string) {
        if (prop === 'queryOptions') {
          return ({ input }: { input?: unknown } = {}) => ({
            queryKey: ['orpc', ...path, input ?? {}],
            queryFn: async () => {
              const fullPath = path.join('.');
              const orgKey = rpcState.currentOrg ?? 'org-alpha';
              if (fullPath === 'projects.portfolioProfitability') {
                rpcState.profCalls.push({ org: orgKey, input: input ?? {} });
                return rpcState.profByOrg.get(orgKey) ?? makeEmptyProfitability(false);
              }
              if (fullPath === 'projects.portfolioUtilization') {
                rpcState.utilCalls.push({ org: orgKey, input: input ?? {} });
                return rpcState.utilByOrg.get(orgKey) ?? makeEmptyUtilization(false, 'none');
              }
              return {};
            },
          });
        }
        if (prop === 'key') {
          return () => ['orpc', ...path];
        }
        return makeProxy([...path, prop]);
      },
    });

  return {
    orpc: makeProxy([]),
    queryClient: rpcState.queryClient,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectProfitabilityView } = await import('../src/components/projects/project-profitability-view.tsx');

const TODAY_VN = '2026-12-15';
const PROJ_VND_1 = '0190c4a1-0000-7000-8000-000000001001';
const PROJ_VND_2 = '0190c4a1-0000-7000-8000-000000001002';
const PROJ_USD_1 = '0190c4a1-0000-7000-8000-000000001003';
const CLIENT_A = '0190c4a1-0000-7000-8000-000000002001';
const CLIENT_B = '0190c4a1-0000-7000-8000-000000002002';
const USER_1 = '0190c4a1-0000-7000-8000-000000003001';
const USER_2 = '0190c4a1-0000-7000-8000-000000003002';

function makeEmptyProfitability(canViewFinancials: boolean): ProjectPortfolioProfitabilityResult {
  return {
    asOfDate: TODAY_VN,
    fromOn: null,
    toOn: null,
    canViewFinancials,
    totalsByCurrency: [],
    clients: [],
    projects: [],
    truncated: false,
  };
}

function makeEmptyUtilization(
  canViewUtilization: boolean,
  scope: ProjectPortfolioUtilizationResult['scope'],
  hrSyncStatus: ProjectPortfolioUtilizationResult['hrSyncStatus'] = 'synced',
): ProjectPortfolioUtilizationResult {
  return {
    asOfDate: TODAY_VN,
    fromOn: '2026-11-16',
    toOn: TODAY_VN,
    canViewUtilization,
    scope,
    hrSyncStatus,
    workingDaysInRange: 22,
    holidayDays: 0,
    holidays: [],
    teamTotals: {
      memberCount: 0,
      grossCapacityMinutes: 0,
      availableCapacityMinutes: 0,
      grossCapacityHours: '0.00',
      availableCapacityHours: '0.00',
      totalLoggedMinutes: 0,
      billableLoggedMinutes: 0,
      nonBillableLoggedMinutes: 0,
      totalLoggedHours: '0.00',
      billableLoggedHours: '0.00',
      nonBillableLoggedHours: '0.00',
      billableUtilizationPct: null,
      totalUtilizationPct: null,
      billableRatioPct: null,
      status: 'no_capacity',
      overloadedCount: 0,
      highCount: 0,
      optimalCount: 0,
      underutilizedCount: 0,
      noCapacityCount: 0,
    },
    members: [],
    truncated: false,
  };
}

function makeSampleProfitability(): ProjectPortfolioProfitabilityResult {
  return {
    asOfDate: TODAY_VN,
    fromOn: null,
    toOn: null,
    canViewFinancials: true,
    totalsByCurrency: [
      {
        currency: 'VND',
        projectCount: 2,
        healthyCount: 1,
        thinCount: 1,
        negativeCount: 0,
        noneCount: 0,
        billedRevenueAmount: '120000000.0000',
        unbilledWipAmount: '30000000.0000',
        recognizedRevenueAmount: '150000000.0000',
        laborCostAmount: '90000000.0000',
        directExpenseAmount: '15000000.0000',
        totalCostAmount: '105000000.0000',
        netProfitAmount: '45000000.0000',
        netMarginPct: '30.0',
        marginHealth: 'healthy',
        totalLoggedMinutes: 9000,
        billableLoggedMinutes: 7500,
        nonBillableLoggedMinutes: 1500,
        totalLoggedHours: '150.00',
        billableLoggedHours: '125.00',
        nonBillableLoggedHours: '25.00',
        effectiveHourlyRate: '1000000',
      },
      {
        currency: 'USD',
        projectCount: 1,
        healthyCount: 0,
        thinCount: 0,
        negativeCount: 1,
        noneCount: 0,
        billedRevenueAmount: '4000.0000',
        unbilledWipAmount: '1000.0000',
        recognizedRevenueAmount: '5000.0000',
        laborCostAmount: '5500.0000',
        directExpenseAmount: '500.0000',
        totalCostAmount: '6000.0000',
        netProfitAmount: '-1000.0000',
        netMarginPct: '-20.0',
        marginHealth: 'negative',
        totalLoggedMinutes: 3000,
        billableLoggedMinutes: 2400,
        nonBillableLoggedMinutes: 600,
        totalLoggedHours: '50.00',
        billableLoggedHours: '40.00',
        nonBillableLoggedHours: '10.00',
        effectiveHourlyRate: '100.00',
      },
    ],
    clients: [
      {
        clientPartyId: CLIENT_A,
        clientPartyName: 'Acme Vietnam JSC',
        currency: 'VND',
        projectCount: 2,
        billedRevenueAmount: '120000000.0000',
        unbilledWipAmount: '30000000.0000',
        recognizedRevenueAmount: '150000000.0000',
        laborCostAmount: '90000000.0000',
        directExpenseAmount: '15000000.0000',
        totalCostAmount: '105000000.0000',
        netProfitAmount: '45000000.0000',
        netMarginPct: '30.0',
        marginHealth: 'healthy',
        totalLoggedMinutes: 9000,
        billableLoggedMinutes: 7500,
        nonBillableLoggedMinutes: 1500,
        totalLoggedHours: '150.00',
        billableLoggedHours: '125.00',
        nonBillableLoggedHours: '25.00',
        effectiveHourlyRate: '1000000',
      },
      {
        clientPartyId: CLIENT_B,
        clientPartyName: 'Global Export Co',
        currency: 'USD',
        projectCount: 1,
        billedRevenueAmount: '4000.0000',
        unbilledWipAmount: '1000.0000',
        recognizedRevenueAmount: '5000.0000',
        laborCostAmount: '5500.0000',
        directExpenseAmount: '500.0000',
        totalCostAmount: '6000.0000',
        netProfitAmount: '-1000.0000',
        netMarginPct: '-20.0',
        marginHealth: 'negative',
        totalLoggedMinutes: 3000,
        billableLoggedMinutes: 2400,
        nonBillableLoggedMinutes: 600,
        totalLoggedHours: '50.00',
        billableLoggedHours: '40.00',
        nonBillableLoggedHours: '10.00',
        effectiveHourlyRate: '100.00',
      },
    ],
    projects: [
      {
        projectId: PROJ_VND_1,
        projectName: 'ERP Rollout Phase 1',
        status: 'active',
        visibility: 'org',
        billingMode: 'fixed_fee',
        currency: 'VND',
        contractBudgetAmount: '100000000.00',
        retainerHoursCap: null,
        retainerHoursUsedRatio: null,
        clientPartyId: CLIENT_A,
        clientPartyName: 'Acme Vietnam JSC',
        ownerUserId: USER_1,
        ownerName: 'Minh Tran',
        hasBillableMilestones: true,
        billedMilestonesAmount: '90000000.0000',
        unbilledMilestonesAmount: '10000000.0000',
        billedTimeAmount: '0.0000',
        unbilledTimeAmount: '0.0000',
        billedExpenseAmount: '0.0000',
        unbilledExpenseAmount: '0.0000',
        billedRevenueAmount: '90000000.0000',
        unbilledWipAmount: '10000000.0000',
        recognizedRevenueAmount: '100000000.0000',
        laborCostAmount: '55000000.0000',
        directExpenseAmount: '5000000.0000',
        totalCostAmount: '60000000.0000',
        netProfitAmount: '40000000.0000',
        netMarginPct: '40.0',
        marginHealth: 'healthy',
        totalLoggedMinutes: 6000,
        billableLoggedMinutes: 5400,
        nonBillableLoggedMinutes: 600,
        totalLoggedHours: '100.00',
        billableLoggedHours: '90.00',
        nonBillableLoggedHours: '10.00',
        effectiveHourlyRate: '1000000',
      },
      {
        projectId: PROJ_VND_2,
        projectName: 'Monthly Advisory Retainer',
        status: 'active',
        visibility: 'org',
        billingMode: 'retainer',
        currency: 'VND',
        contractBudgetAmount: null,
        retainerHoursCap: '50.00',
        retainerHoursUsedRatio: '100.0',
        clientPartyId: CLIENT_A,
        clientPartyName: 'Acme Vietnam JSC',
        ownerUserId: USER_1,
        ownerName: 'Minh Tran',
        hasBillableMilestones: false,
        billedMilestonesAmount: '0.0000',
        unbilledMilestonesAmount: '0.0000',
        billedTimeAmount: '30000000.0000',
        unbilledTimeAmount: '20000000.0000',
        billedExpenseAmount: '0.0000',
        unbilledExpenseAmount: '0.0000',
        billedRevenueAmount: '30000000.0000',
        unbilledWipAmount: '20000000.0000',
        recognizedRevenueAmount: '50000000.0000',
        laborCostAmount: '35000000.0000',
        directExpenseAmount: '10000000.0000',
        totalCostAmount: '45000000.0000',
        netProfitAmount: '5000000.0000',
        netMarginPct: '10.0',
        marginHealth: 'thin',
        totalLoggedMinutes: 3000,
        billableLoggedMinutes: 2100,
        nonBillableLoggedMinutes: 900,
        totalLoggedHours: '50.00',
        billableLoggedHours: '35.00',
        nonBillableLoggedHours: '15.00',
        effectiveHourlyRate: '1000000',
      },
      {
        projectId: PROJ_USD_1,
        projectName: 'US Portal Redesign',
        status: 'active',
        visibility: 'org',
        billingMode: 'time_and_materials',
        currency: 'USD',
        contractBudgetAmount: null,
        retainerHoursCap: null,
        retainerHoursUsedRatio: null,
        clientPartyId: CLIENT_B,
        clientPartyName: 'Global Export Co',
        ownerUserId: USER_2,
        ownerName: 'Lan Pham',
        hasBillableMilestones: false,
        billedMilestonesAmount: '0.0000',
        unbilledMilestonesAmount: '0.0000',
        billedTimeAmount: '4000.0000',
        unbilledTimeAmount: '1000.0000',
        billedExpenseAmount: '0.0000',
        unbilledExpenseAmount: '0.0000',
        billedRevenueAmount: '4000.0000',
        unbilledWipAmount: '1000.0000',
        recognizedRevenueAmount: '5000.0000',
        laborCostAmount: '5500.0000',
        directExpenseAmount: '500.0000',
        totalCostAmount: '6000.0000',
        netProfitAmount: '-1000.0000',
        netMarginPct: '-20.0',
        marginHealth: 'negative',
        totalLoggedMinutes: 3000,
        billableLoggedMinutes: 2400,
        nonBillableLoggedMinutes: 600,
        totalLoggedHours: '50.00',
        billableLoggedHours: '40.00',
        nonBillableLoggedHours: '10.00',
        effectiveHourlyRate: '100.00',
      },
    ],
    truncated: false,
  };
}

function makeSampleUtilization(
  overrides: Partial<ProjectPortfolioUtilizationResult> = {},
): ProjectPortfolioUtilizationResult {
  return {
    asOfDate: TODAY_VN,
    fromOn: '2026-11-16',
    toOn: TODAY_VN,
    canViewUtilization: true,
    scope: 'org',
    hrSyncStatus: 'synced',
    workingDaysInRange: 22,
    holidayDays: 1,
    holidays: [{ date: '2026-11-20', name: 'Test Holiday', kind: 'holiday', source: 'vietnam_statutory' }],
    teamTotals: {
      memberCount: 2,
      grossCapacityMinutes: 21120,
      availableCapacityMinutes: 19200,
      grossCapacityHours: '352.00',
      availableCapacityHours: '320.00',
      totalLoggedMinutes: 16200,
      billableLoggedMinutes: 13200,
      nonBillableLoggedMinutes: 3000,
      totalLoggedHours: '270.00',
      billableLoggedHours: '220.00',
      nonBillableLoggedHours: '50.00',
      billableUtilizationPct: '68.8',
      totalUtilizationPct: '84.4',
      billableRatioPct: '81.5',
      status: 'optimal',
      overloadedCount: 1,
      highCount: 0,
      optimalCount: 1,
      underutilizedCount: 0,
      noCapacityCount: 0,
    },
    members: [
      {
        userId: USER_1,
        role: 'owner',
        displayName: 'Minh Tran',
        email: 'minh@example.com',
        weeklyCapacityMinutes: 2400,
        hasCapacityOverride: false,
        workingDaysInRange: 22,
        leaveDays: '2.0',
        leaveDates: ['2026-12-01', '2026-12-02'],
        availableWorkingDays: '20.0',
        grossCapacityMinutes: 10560,
        availableCapacityMinutes: 9600,
        grossCapacityHours: '176.00',
        availableCapacityHours: '160.00',
        totalLoggedMinutes: 10200,
        billableLoggedMinutes: 8400,
        nonBillableLoggedMinutes: 1800,
        totalLoggedHours: '170.00',
        billableLoggedHours: '140.00',
        nonBillableLoggedHours: '30.00',
        billableUtilizationPct: '87.5',
        totalUtilizationPct: '106.3',
        billableRatioPct: '82.4',
        status: 'overloaded',
        projectBreakdown: [
          {
            projectId: PROJ_VND_1,
            projectName: 'ERP Rollout Phase 1',
            totalMinutes: 6000,
            billableMinutes: 5400,
            nonBillableMinutes: 600,
            totalHours: '100.00',
            billableHours: '90.00',
          },
        ],
      },
      {
        userId: USER_2,
        role: 'member',
        displayName: 'Lan Pham',
        email: 'lan@example.com',
        weeklyCapacityMinutes: 2400,
        hasCapacityOverride: false,
        workingDaysInRange: 22,
        leaveDays: '0',
        leaveDates: [],
        availableWorkingDays: '22.0',
        grossCapacityMinutes: 10560,
        availableCapacityMinutes: 9600,
        grossCapacityHours: '176.00',
        availableCapacityHours: '160.00',
        totalLoggedMinutes: 6000,
        billableLoggedMinutes: 4800,
        nonBillableLoggedMinutes: 1200,
        totalLoggedHours: '100.00',
        billableLoggedHours: '80.00',
        nonBillableLoggedHours: '20.00',
        billableUtilizationPct: '50.0',
        totalUtilizationPct: '62.5',
        billableRatioPct: '80.0',
        status: 'underutilized',
        projectBreakdown: [],
      },
    ],
    truncated: false,
    ...overrides,
  };
}

function wrap(node: ReactNode, locale: 'vi' | 'en' = 'vi'): ReactNode {
  return (
    <QueryClientProvider client={rpcState.queryClient}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

const domHarness = createScopedDomHarness();

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
}

async function mountInDom(node: ReactNode): Promise<{ container: FakeDomNode; rerender: (next: ReactNode) => Promise<void> }> {
  await domHarness.teardownScopedDom();
  const container = domHarness.installScopedDom();
  (globalThis.document as unknown as Record<string, unknown>).oninput = null;
  (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  const mountEl = new FakeDomNode(1, 'div');
  container.appendChild(mountEl);
  const root = createRoot(mountEl as unknown as Element);
  domHarness.setMountedRoot(root);
  await act(async () => {
    root.render(node);
  });
  await flushAsync();
  return {
    container,
    rerender: async (next: ReactNode) => {
      await act(async () => {
        root.render(next);
      });
      await flushAsync();
    },
  };
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return root.querySelector(`[data-testid="${testId}"]`) as FakeDomNode | null;
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('Wave 34B Slice 2: pure profitability helpers & formula-safe CSV (#10648)', () => {
  it('validates VN date window presets and caps profitability <= 366d and utilization <= 90d', () => {
    expect(resolveProfitabilityDateWindow('all', TODAY_VN, '', '')).toMatchObject({
      fromOn: undefined,
      toOn: undefined,
      error: null,
    });
    expect(resolveProfitabilityDateWindow('this_month', TODAY_VN, '', '')).toMatchObject({
      fromOn: '2026-12-01',
      toOn: TODAY_VN,
      error: null,
    });
    expect(resolveProfitabilityDateWindow('this_quarter', TODAY_VN, '', '')).toMatchObject({
      fromOn: '2026-10-01',
      toOn: TODAY_VN,
      error: null,
    });
    expect(resolveProfitabilityDateWindow('custom', TODAY_VN, '2025-01-01', '2026-12-15').error).toBe('too_long');
    expect(resolveProfitabilityDateWindow('custom', TODAY_VN, '2026-12-15', '2026-12-01').error).toBe('reversed');

    expect(resolveUtilizationDateWindow('last_30d', TODAY_VN, '', '')).toMatchObject({
      fromOn: '2026-11-16',
      toOn: TODAY_VN,
      error: null,
    });
    expect(resolveUtilizationDateWindow('custom', TODAY_VN, '2026-09-01', '2026-12-15').error).toBe('too_long');
    expect(resolveUtilizationDateWindow('custom', TODAY_VN, '2026-09-17', '2026-12-15')).toMatchObject({
      fromOn: '2026-09-17',
      toOn: '2026-12-15',
      error: null,
    });
  });

  it('sorts and filters clients and projects using exact decimal.js comparisons', () => {
    const sample = makeSampleProfitability();
    const byMarginAsc = sortProfitabilityProjects(sample.projects, 'net_margin_asc');
    expect(byMarginAsc.map((p) => p.projectId)).toEqual([PROJ_USD_1, PROJ_VND_2, PROJ_VND_1]);

    const byProfitDesc = sortProfitabilityProjects(sample.projects, 'net_profit_desc');
    expect(byProfitDesc.map((p) => p.projectId)).toEqual([PROJ_VND_1, PROJ_VND_2, PROJ_USD_1]);

    const vndThin = filterProfitabilityProjects(sample.projects, {
      currency: 'VND',
      health: 'thin',
      search: 'retainer',
    });
    expect(vndThin.map((p) => p.projectId)).toEqual([PROJ_VND_2]);

    const clientsByMargin = sortProfitabilityClients(sample.clients, 'net_margin_asc');
    expect(clientsByMargin.map((c) => c.currency)).toEqual(['USD', 'VND']);

    const usdClients = filterProfitabilityClients(
      sample.clients,
      { currency: 'USD', health: 'all', search: 'export' },
      'Unassigned',
    );
    expect(usdClients).toHaveLength(1);
    expect(usdClients[0]?.clientPartyId).toBe(CLIENT_B);
  });

  it('computes stacked utilization bar segments cleanly for normal and overloaded states', () => {
    const normal = computeUtilizationBarSegments({
      availableCapacityMinutes: 1000,
      billableLoggedMinutes: 600,
      nonBillableLoggedMinutes: 200,
      totalLoggedMinutes: 800,
    });
    expect(normal).toEqual({ billableWidthPct: 60, nonBillableWidthPct: 20, isOverloaded: false });

    const overloaded = computeUtilizationBarSegments({
      availableCapacityMinutes: 1000,
      billableLoggedMinutes: 900,
      nonBillableLoggedMinutes: 300,
      totalLoggedMinutes: 1200,
    });
    expect(overloaded.isOverloaded).toBe(true);
    expect(overloaded.billableWidthPct + overloaded.nonBillableWidthPct).toBeCloseTo(100, 1);
  });

  it('builds UTF-8 BOM CSV exports that neutralize formula injection including leading whitespace', () => {
    const sample = makeSampleProfitability();
    const evilProject = {
      ...sample.projects[0]!,
      projectName: '  =HYPERLINK("http://evil.example","Click")',
      clientPartyName: '+CMD|" /C calc"!A0',
      ownerName: '@SUM(A1:A2)',
    };
    const profLabels: ProfitabilityCsvLabels = {
      headers: {
        name: 'Project',
        client: 'Client',
        projectCount: 'Projects',
        status: 'Status',
        billingMode: 'Billing mode',
        currency: 'Currency',
        billedRevenue: 'Billed',
        unbilledWip: 'Unbilled WIP',
        recognizedRevenue: 'Recognized',
        laborCost: 'Labor',
        directExpense: 'Expense',
        totalCost: 'Total cost',
        netProfit: 'Net profit',
        netMarginPct: 'Margin %',
        marginHealth: 'Health',
        billableHours: 'Billable hrs',
        nonBillableHours: 'Non-billable hrs',
        totalHours: 'Total hrs',
        effectiveHourlyRate: 'EHR',
        owner: 'Owner',
      },
      unassignedClient: 'Unassigned',
      statusLabels: { active: 'Active' },
      billingModeLabels: { fixed_fee: 'Fixed fee' },
      marginHealthLabels: { healthy: 'Healthy', thin: 'Thin', negative: 'Negative', none: 'No data' },
    };

    const projCsv = buildProjectsProfitabilityCsv([evilProject, sample.projects[2]!], profLabels);
    expect(projCsv.startsWith(CSV_UTF8_BOM)).toBe(true);
    expect(projCsv).toContain(`"'  =HYPERLINK(""http://evil.example"",""Click"")"`);
    expect(projCsv).toContain(`"'+CMD|"" /C calc""!A0"`);
    expect(projCsv).toContain(`'@SUM(A1:A2)`);
    // Negative numeric money and margin cells export as plain numeric literals (no leading apostrophe).
    expect(projCsv).toContain(',-1000.0000,-20.0,');
    expect(projCsv).not.toContain("'-1000.0000");
    expect(projCsv).not.toContain("'-20.0");

    const clientCsv = buildClientsProfitabilityCsv(
      [{ ...sample.clients[0]!, clientPartyName: '\t=1+1' }, sample.clients[1]!],
      profLabels,
    );
    expect(clientCsv.startsWith(CSV_UTF8_BOM)).toBe(true);
    expect(clientCsv).toContain(`'\t=1+1`);
    expect(clientCsv).toContain(',-1000.0000,-20.0,');
    expect(clientCsv).not.toContain("'-1000.0000");

    const utilLabels: UtilizationCsvLabels = {
      headers: {
        member: 'Member',
        email: 'Email',
        availableCapacityHours: 'Capacity',
        leaveDays: 'Leave',
        billableHours: 'Billable',
        nonBillableHours: 'Non-billable',
        totalLoggedHours: 'Total',
        billableUtilizationPct: 'Billable %',
        totalUtilizationPct: 'Total %',
        billableRatioPct: 'Share %',
        status: 'Status',
      },
      statusLabels: {
        overloaded: 'Overloaded',
        high: 'High',
        optimal: 'Optimal',
        underutilized: 'Underutilized',
        no_capacity: 'No capacity',
      },
    };
    const utilCsv = buildUtilizationCsv(
      [{ ...makeSampleUtilization().members[0]!, displayName: '-2+3', email: 'safe@example.com' }],
      utilLabels,
    );
    expect(utilCsv.startsWith(CSV_UTF8_BOM)).toBe(true);
    expect(utilCsv).toContain(`'-2+3`);
  });
});

describe('Wave 34B Slice 2: ProjectProfitabilityView UI, RBAC, Org Switch & i18n (#10648)', () => {
  beforeEach(() => {
    rpcState.queryClient.clear();
    rpcState.currentOrg = 'org-alpha';
    rpcState.profByOrg.clear();
    rpcState.utilByOrg.clear();
    rpcState.profCalls = [];
    rpcState.utilCalls = [];
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders separate per-currency KPI strips, Client/Project views, Utilization bars with HR leave badges, and advisorSlot', async () => {
    rpcState.profByOrg.set('org-alpha', makeSampleProfitability());
    rpcState.utilByOrg.set('org-alpha', makeSampleUtilization());

    const { container } = await mountInDom(
      wrap(
        <ProjectProfitabilityView
          slug="org-alpha"
          todayVnOverride={TODAY_VN}
          advisorSlot={<div data-testid="mock-s3-margin-advisor">S3 Margin Advisor Slot</div>}
        />,
        'vi',
      ),
    );

    expect(findByTestId(container, 'profitability-advisor-slot')).not.toBeNull();
    expect(findByTestId(container, 'mock-s3-margin-advisor')?.textContent).toContain('S3 Margin Advisor Slot');
    const vndStrip = findByTestId(container, 'profitability-kpi-strip-VND');
    const usdStrip = findByTestId(container, 'profitability-kpi-strip-USD');
    expect(vndStrip).not.toBeNull();
    expect(usdStrip).not.toBeNull();
    expect(vndStrip?.textContent).toContain('120.000.000 VND');
    expect(usdStrip?.textContent).toContain('-1.000,00 USD');
    const clientsTable = findByTestId(container, 'profitability-clients-table');
    expect(clientsTable).not.toBeNull();
    expect(clientsTable?.textContent).toContain('Acme Vietnam JSC');
    expect(clientsTable?.textContent).toContain('Global Export Co');
    const leaveBadge = findByTestId(container, `utilization-leave-badge-${USER_1}`);
    expect(leaveBadge).not.toBeNull();
    expect(leaveBadge?.textContent).toContain('2 ngày phép');
    expect(findByTestId(container, `utilization-bar-billable-${USER_1}`)).not.toBeNull();

    // Switch to Projects mode and verify clickable project link to /$slug/projects/$id.
    const projectsBtn = findByTestId(container, 'profitability-mode-projects');
    expect(projectsBtn).not.toBeNull();
    await act(async () => {
      clickNode(projectsBtn!);
    });
    await flushAsync();

    const projectsTable = findByTestId(container, 'profitability-projects-table');
    expect(projectsTable).not.toBeNull();
    expect(projectsTable?.textContent).toContain('ERP Rollout Phase 1');
    const projectLink = projectsTable?.querySelector(`a[href="/org-alpha/projects/${PROJ_VND_1}"]`);
    expect(projectLink).not.toBeNull();
    expect(projectLink?.getAttribute('href')).toBe(`/org-alpha/projects/${PROJ_VND_1}`);
  });

  it('shows muted VN holiday hint when HR is unavailable and enforces RBAC for viewer vs non-manager member', () => {
    // 1) Viewer: zero financial or utilization data leaked
    rpcState.queryClient.setQueryData(
      ['orpc', 'projects', 'portfolioProfitability', {}],
      makeEmptyProfitability(false),
    );
    rpcState.queryClient.setQueryData(
      ['orpc', 'projects', 'portfolioUtilization', { fromOn: '2026-11-16', toOn: TODAY_VN }],
      makeEmptyUtilization(false, 'none'),
    );
    const viewerHtml = renderToStaticMarkup(
      wrap(<ProjectProfitabilityView slug="org-alpha" todayVnOverride={TODAY_VN} />, 'en'),
    );
    expect(viewerHtml).toContain('data-testid="profitability-viewer-notice"');
    expect(viewerHtml).not.toContain('data-testid="profitability-kpi-strips"');
    expect(viewerHtml).not.toContain('data-testid="utilization-member-list"');

    // 2) Ordinary non-manager member: financials restricted + own utilization visible + HR unavailable hint
    rpcState.queryClient.clear();
    rpcState.queryClient.setQueryData(
      ['orpc', 'projects', 'portfolioProfitability', {}],
      makeEmptyProfitability(false),
    );
    rpcState.queryClient.setQueryData(
      ['orpc', 'projects', 'portfolioUtilization', { fromOn: '2026-11-16', toOn: TODAY_VN }],
      makeSampleUtilization({
        scope: 'self_only',
        hrSyncStatus: 'hr_unavailable',
        members: [makeSampleUtilization().members[1]!],
      }),
    );
    const memberHtml = renderToStaticMarkup(
      wrap(<ProjectProfitabilityView slug="org-alpha" todayVnOverride={TODAY_VN} />, 'en'),
    );
    expect(memberHtml).toContain('data-testid="profitability-financials-restricted"');
    expect(memberHtml).toContain('data-testid="utilization-self-only-badge"');
    expect(memberHtml).toContain('data-testid="utilization-hr-unavailable-hint"');
    expect(memberHtml).toContain('Lan Pham');
    expect(memberHtml).not.toContain('Minh Tran');
  });

  it('clears org-scoped state on org switch so Org A data never leaks into Org B', async () => {
    rpcState.profByOrg.set('org-alpha', makeSampleProfitability());
    rpcState.utilByOrg.set('org-alpha', makeSampleUtilization());
    rpcState.profByOrg.set('org-beta', makeEmptyProfitability(true));
    rpcState.utilByOrg.set('org-beta', makeEmptyUtilization(true, 'org'));

    const { container, rerender } = await mountInDom(
      wrap(<ProjectProfitabilityView slug="org-alpha" todayVnOverride={TODAY_VN} />, 'en'),
    );
    expect(container.textContent).toContain('Acme Vietnam JSC');

    // Simulate org switch: switch active org slug and clear query cache (as Ludy shell does).
    rpcState.currentOrg = 'org-beta';
    rpcState.queryClient.clear();
    await rerender(wrap(<ProjectProfitabilityView slug="org-beta" todayVnOverride={TODAY_VN} />, 'en'));

    expect(container.textContent).not.toContain('Acme Vietnam JSC');
    expect(container.textContent).not.toContain('120,000,000 VND');
  });

  it('maintains strict VI/EN i18n key parity, zero em/en dashes, zero coworker names, and zero forbidden terms', () => {
    const flatten = (obj: unknown, prefix = ''): Record<string, string> => {
      const out: Record<string, string> = {};
      if (!obj || typeof obj !== 'object') return out;
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        const key = prefix ? `${prefix}.${k}` : k;
        if (typeof v === 'string') {
          out[key] = v;
        } else if (v && typeof v === 'object') {
          Object.assign(out, flatten(v, key));
        }
      }
      return out;
    };

    const viProf = flatten((viMessages.projects as Record<string, unknown>).profitability, 'projects.profitability');
    const enProf = flatten((en.projects as Record<string, unknown>).profitability, 'projects.profitability');
    viProf['projects.viewSwitcher.profitability'] = viMessages.projects.viewSwitcher.profitability;
    enProf['projects.viewSwitcher.profitability'] = en.projects.viewSwitcher.profitability;
    viProf['today.items.projects.marginThin'] = viMessages.today.items.projects.marginThin;
    enProf['today.items.projects.marginThin'] = en.today.items.projects.marginThin;

    expect(Object.keys(viProf).sort()).toEqual(Object.keys(enProf).sort());
    expect(Object.keys(viProf).length).toBeGreaterThan(40);

    for (const [k, val] of Object.entries(viProf)) {
      expect(val, `vi ${k}`).not.toMatch(/[\u2013\u2014]/);
      expect(val, `vi ${k}`).not.toMatch(/\b(Vy|Ly|Uy|Dy|My|Ty)\b/);
      expect(val, `vi ${k}`).not.toMatch(/trợ lý|assistant/i);
    }
    for (const [k, val] of Object.entries(enProf)) {
      expect(val, `en ${k}`).not.toMatch(/[\u2013\u2014]/);
      expect(val, `en ${k}`).not.toMatch(/\b(Vy|Ly|Uy|Dy|My|Ty)\b/);
      expect(val, `en ${k}`).not.toMatch(/trợ lý|assistant/i);
      expect(val, `en ${k}`).not.toMatch(/\bMy\s+/);
    }
  });
});
