// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17E Slice 2 (Refs #8341): Unit & SSR rendering tests for Cross-Project Portfolio Table,
// Multi-Project Roadmap Gantt, derived date resolution, and CSV formula-injection neutralization.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProjectPortfolioItem, ProjectPortfolioOverviewResult } from '@ludy/kernel-contract';
import { TooltipProvider } from '@ludy/ui/components/tooltip';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  MAX_PORTFOLIO_GANTT_MONTHS,
  buildPortfolioCsv,
  computePortfolioGanttBar,
  computePortfolioGanttWindow,
  computePortfolioMilestonePosition,
  resolveEffectiveProjectSpan,
} from '../src/lib/project-portfolio.ts';

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'queryOptions') return (opts?: { input?: unknown }) => ({ queryKey: [...path, opts?.input], queryFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: queryClientState.current,
    errorMessage: String,
  };
});

vi.mock('../src/components/notes-panel.tsx', () => ({
  notesInstalled: () => true,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Link: ({ to, params: _params, children, ...rest }: { to: string; params?: unknown; children: ReactNode; [k: string]: unknown }) => (
    <a href={to} {...(rest as object)}>
      {children}
    </a>
  ),
}));

const { ProjectPortfolioView } = await import('../src/components/projects/project-portfolio-view.tsx');
const { ProjectPortfolioGantt } = await import('../src/components/projects/project-portfolio-gantt.tsx');

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      <TooltipProvider>{node}</TooltipProvider>
    </IntlProvider>
  </QueryClientProvider>
);

const PROJECT_EXPLICIT: ProjectPortfolioItem = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Website Revamp',
  description: 'Client redesign',
  ownerUserId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  ownerName: 'Nguyen Van A',
  status: 'active',
  visibility: 'org',
  startOn: '2026-06-01',
  targetOn: '2026-08-31',
  derivedStartOn: '2026-06-05',
  derivedTargetOn: '2026-08-20',
  healthStatus: 'on_track',
  totalTasks: 10,
  completedTasks: 6,
  inProgressTasks: 3,
  overdueTasks: 0,
  completionPct: 60,
  milestones: [
    {
      id: 'm1111111-1111-4111-8111-111111111111',
      name: 'Design Freeze',
      dueOn: '2026-07-15',
      completedAt: null,
      status: 'open',
    },
  ],
  budgetSummary: {
    billingMode: 'fixed_fee',
    currency: 'VND',
    budgetAmount: '50000000.00',
    spentAmount: '42000000.00',
    unbilledAmount: '42000000.00',
    remainingAmount: '8000000.00',
    burnPct: '84.0',
    budgetHours: '100.00',
    hoursUsed: '84.00',
    remainingHours: '16.00',
    hoursBurnPct: '84.0',
    status: 'warning_80',
    hasBudget: true,
  },
  canManage: true,
  canWrite: true,
  updatedAt: '2026-07-01T00:00:00.000Z',
};

const PROJECT_DERIVED: ProjectPortfolioItem = {
  id: '22222222-2222-4222-8222-222222222222',
  name: 'Mobile App Pilot',
  description: null,
  ownerUserId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  ownerName: 'Tran Thi B',
  status: 'active',
  visibility: 'private',
  startOn: null,
  targetOn: null,
  derivedStartOn: '2026-06-15',
  derivedTargetOn: '2026-09-10',
  healthStatus: 'at_risk',
  totalTasks: 8,
  completedTasks: 2,
  inProgressTasks: 4,
  overdueTasks: 2,
  completionPct: 25,
  milestones: [],
  budgetSummary: null,
  canManage: false,
  canWrite: false,
  updatedAt: '2026-07-01T00:00:00.000Z',
};

const OVERVIEW_FIXTURE: ProjectPortfolioOverviewResult = {
  asOfDate: '2026-07-05',
  projects: [PROJECT_EXPLICIT, PROJECT_DERIVED],
  owners: [
    { userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', displayName: 'Nguyen Van A', email: 'a@example.com' },
    { userId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', displayName: 'Tran Thi B', email: 'b@example.com' },
  ],
  workload: [
    {
      userId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      displayName: 'Tran Thi B',
      email: 'b@example.com',
      activeTaskCount: 6,
      overdueTaskCount: 2,
      projectCount: 2,
    },
  ],
  totals: {
    projectCount: 2,
    onTrackCount: 1,
    atRiskCount: 1,
    offTrackCount: 0,
    unsetHealthCount: 0,
    totalTasks: 18,
    completedTasks: 8,
    overdueTasks: 2,
  },
  canWrite: true,
  truncated: false,
};

describe('Wave 17E portfolio helpers: span resolution, CSV formula neutralization & Gantt geometry', () => {
  it('prefers explicit dates and falls back cleanly to derived dates', () => {
    expect(resolveEffectiveProjectSpan(PROJECT_EXPLICIT)).toEqual({
      startOn: '2026-06-01',
      targetOn: '2026-08-31',
      isDerived: false,
    });
    expect(resolveEffectiveProjectSpan(PROJECT_DERIVED)).toEqual({
      startOn: '2026-06-15',
      targetOn: '2026-09-10',
      isDerived: true,
    });
    expect(
      resolveEffectiveProjectSpan({
        startOn: null,
        targetOn: null,
        derivedStartOn: null,
        derivedTargetOn: null,
      }),
    ).toBeNull();
  });

  it('neutralizes CSV spreadsheet formula prefixes (=, +, -, @, tab, CR, leading space) with UTF-8 BOM', () => {
    const formulaProjects: ProjectPortfolioItem[] = [
      { ...PROJECT_EXPLICIT, name: '=HYPERLINK("http://evil.test","click")', ownerName: '+cmd|calc' },
      { ...PROJECT_DERIVED, name: ' -2+3', ownerName: '@SUM(A1:A2)' },
      { ...PROJECT_DERIVED, id: '33333333-3333-4333-8333-333333333333', name: '\t=1+1', ownerName: '\r=2+2' },
    ];
    const csv = buildPortfolioCsv(formulaProjects, {
      headers: {
        project: 'Project',
        status: 'Status',
        visibility: 'Visibility',
        health: 'Health',
        startOn: 'Start',
        targetOn: 'Target',
        scheduleSource: 'Source',
        progress: 'Progress',
        tasks: 'Tasks',
        overdue: 'Overdue',
        budgetBurn: 'Budget',
        owner: 'Owner',
      },
      statusLabels: { active: 'Active' },
      visibilityLabels: { org: 'Org', private: 'Private' },
      healthLabels: { on_track: 'On track', at_risk: 'At risk', off_track: 'Off track', unset: 'Unset' },
      scheduleSourceExplicit: 'Explicit',
      scheduleSourceDerived: 'Derived',
      scheduleSourceUnset: 'Unscheduled',
      unassignedOwner: 'Unassigned',
    });

    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain(`"'=HYPERLINK(""http://evil.test"",""click"")"`);
    expect(csv).toContain(`'+cmd|calc`);
    expect(csv).toContain(`' -2+3`);
    expect(csv).toContain(`'@SUM(A1:A2)`);
    expect(csv).toContain(`'\t=1+1`);
    expect(csv).toContain(`"'\r=2+2"`);
  });

  it('computes month and quarter zoom buckets, Today marker, bar bounds, and milestone positions', () => {
    const monthWin = computePortfolioGanttWindow(OVERVIEW_FIXTURE.projects, '2026-07-05', 'month', 'vi');
    expect(monthWin.buckets.length).toBeGreaterThanOrEqual(4);
    expect(monthWin.buckets[0]?.label).toMatch(/^Th\d+\/\d{4}$/);
    expect(monthWin.todayPct).not.toBeNull();

    const quarterWin = computePortfolioGanttWindow(OVERVIEW_FIXTURE.projects, '2026-07-05', 'quarter', 'en');
    expect(quarterWin.buckets.length).toBeGreaterThanOrEqual(2);
    expect(quarterWin.buckets[0]?.label).toMatch(/^Q[1-4] \d{4}$/);

    const bar = computePortfolioGanttBar(PROJECT_EXPLICIT, monthWin.windowStart, monthWin.totalDays);
    expect(bar).not.toBeNull();
    expect(bar!.isDerived).toBe(false);
    expect(bar!.widthPct).toBeGreaterThan(5);

    const msPct = computePortfolioMilestonePosition('2026-07-15', monthWin.windowStart, monthWin.totalDays);
    expect(msPct).not.toBeNull();
    expect(msPct!).toBeGreaterThan(0);
    expect(msPct!).toBeLessThan(100);
  });

  it('bounds Gantt buckets to 60 months / 20 quarters on extreme date spans and drops out-of-window bars', () => {
    const extremeProjects: ProjectPortfolioItem[] = [
      { ...PROJECT_EXPLICIT, id: '44444444-4444-4444-8444-444444444444', startOn: '2000-01-01', targetOn: '2099-12-31' },
    ];
    const monthWin = computePortfolioGanttWindow(extremeProjects, '2026-07-05', 'month', 'en');
    expect(monthWin.buckets.length).toBeLessThanOrEqual(MAX_PORTFOLIO_GANTT_MONTHS);
    expect(monthWin.todayPct).not.toBeNull();

    const quarterWin = computePortfolioGanttWindow(extremeProjects, '2026-07-05', 'quarter', 'en');
    expect(quarterWin.buckets.length).toBeLessThanOrEqual(MAX_PORTFOLIO_GANTT_MONTHS / 3);
    expect(quarterWin.todayPct).not.toBeNull();

    // Projects strictly before or after the clamped window must not render phantom edge bars.
    expect(
      computePortfolioGanttBar(
        { startOn: '2000-01-01', targetOn: '2000-06-30', derivedStartOn: null, derivedTargetOn: null },
        monthWin.windowStart,
        monthWin.totalDays,
      ),
    ).toBeNull();
    expect(
      computePortfolioGanttBar(
        { startOn: '2099-01-01', targetOn: '2099-12-31', derivedStartOn: null, derivedTargetOn: null },
        monthWin.windowStart,
        monthWin.totalDays,
      ),
    ).toBeNull();
  });
});

describe('ProjectPortfolioView & ProjectPortfolioGantt SSR rendering', () => {
  const baseFilterProps = {
    slug: 'acme',
    isPending: false,
    error: null,
    isFetching: false,
    refetch: () => undefined,
    healthFilter: 'all' as const,
    ownerFilter: '',
    search: '',
    includeArchived: false,
    onHealthFilterChange: () => undefined,
    onOwnerFilterChange: () => undefined,
    onSearchChange: () => undefined,
    onIncludeArchivedChange: () => undefined,
  };

  it('renders Portfolio Table collapsed summary by default and expanded KPI/Workload strips when requested', () => {
    const viDefaultHtml = renderToStaticMarkup(
      wrap('vi', <ProjectPortfolioView {...baseFilterProps} data={OVERVIEW_FIXTURE} />),
    );
    expect(viDefaultHtml).toContain('data-testid="portfolio-table"');
    expect(viDefaultHtml).toContain('data-testid="portfolio-summary-toggle"');
    expect(viDefaultHtml).toContain('aria-expanded="false"');
    expect(viDefaultHtml).not.toContain('data-testid="portfolio-workload-strip"');

    const viHtml = renderToStaticMarkup(
      wrap('vi', <ProjectPortfolioView {...baseFilterProps} data={OVERVIEW_FIXTURE} initialSummaryExpanded />),
    );
    expect(viHtml).toContain('data-testid="portfolio-table"');
    expect(viHtml).toContain(`data-testid="portfolio-health-select-${PROJECT_EXPLICIT.id}"`);
    expect(viHtml).toContain(`data-testid="portfolio-health-badge-${PROJECT_DERIVED.id}"`);
    expect(viHtml).toContain(`data-testid="portfolio-derived-date-${PROJECT_DERIVED.id}"`);
    expect(viHtml).toContain('Tự suy ra');
    expect(viHtml).toContain('84%');
    expect(viHtml).toContain('data-testid="portfolio-summary-strip"');
    expect(viHtml).toContain('data-testid="portfolio-workload-strip"');
    expect(viHtml).toContain('2 quá hạn');
    expect(viHtml).toContain('data-testid="portfolio-export-csv"');

    const enHtml = renderToStaticMarkup(
      wrap('en', <ProjectPortfolioView {...baseFilterProps} data={OVERVIEW_FIXTURE} />),
    );
    expect(enHtml).toContain('Derived');
    expect(enHtml).toContain('Export CSV');
  });

  it('renders Multi-Project Roadmap Gantt with zoom toggle, Today badge, health bars, milestone diamonds, and empty state', () => {
    const html = renderToStaticMarkup(
      wrap('vi', <ProjectPortfolioGantt {...baseFilterProps} data={OVERVIEW_FIXTURE} />),
    );
    expect(html).toContain('data-testid="projects-portfolio-gantt"');
    expect(html).toContain('data-testid="gantt-zoom-month"');
    expect(html).toContain('data-testid="gantt-zoom-quarter"');
    expect(html).toContain('data-testid="gantt-today-badge"');
    expect(html).toContain(`data-testid="gantt-bar-${PROJECT_EXPLICIT.id}"`);
    expect(html).toContain(`data-testid="gantt-bar-${PROJECT_DERIVED.id}"`);
    expect(html).toContain('data-derived="true"');
    expect(html).toContain('data-testid="gantt-milestone-m1111111-1111-4111-8111-111111111111"');

    const emptyHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectPortfolioGantt
          {...baseFilterProps}
          data={{
            ...OVERVIEW_FIXTURE,
            projects: [],
            workload: [],
            totals: {
              projectCount: 0,
              onTrackCount: 0,
              atRiskCount: 0,
              offTrackCount: 0,
              unsetHealthCount: 0,
              totalTasks: 0,
              completedTasks: 0,
              overdueTasks: 0,
            },
          }}
        />,
      ),
    );
    expect(emptyHtml).toContain('No matching projects in portfolio');
  });
});
