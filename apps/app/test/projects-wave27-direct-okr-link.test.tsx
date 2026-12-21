// SPDX-License-Identifier: AGPL-3.0-only
// Wave 27 Slice 1 (#9636, Refs #9635): Unit & SSR tests for <ProjectHrOkrField>, <ProjectHrOkrBadge>,
// buildProjectDetailsUpdateInput HR OKR payload handling, and Portfolio Company OKR column/filter rendering.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  HrOkrAlignmentObjective,
  ProjectGoalHrAlignment,
  ProjectPortfolioItem,
  ProjectPortfolioOverviewResult,
} from '@ludy/kernel-contract';
import { TooltipProvider } from '@ludy/ui/components/tooltip';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: () => Promise.resolve({ available: false, objectives: [] }),
          });
        }
        if (prop === 'call') return () => Promise.resolve({ available: false, objectives: [] });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    clientForOrg: () => node([]),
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

const { ProjectHrOkrBadge, ProjectHrOkrField } = await import(
  '../src/components/projects/project-hr-okr-field.tsx'
);
const { buildProjectDetailsUpdateInput } = await import('../src/components/project-task-dialog.tsx');
const { ProjectPortfolioView } = await import(
  '../src/components/projects/project-portfolio-view.tsx'
);

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      <TooltipProvider>{node}</TooltipProvider>
    </IntlProvider>
  </QueryClientProvider>
);

const OBJ_ID = '11111111-1111-4111-8111-111111111111';
const KR_ID = '22222222-2222-4222-8222-222222222222';
const PROJ_ID = '33333333-3333-4333-8333-333333333333';

const ACCESSIBLE_ALIGNMENT: ProjectGoalHrAlignment = {
  objectiveId: OBJ_ID,
  keyResultId: KR_ID,
  accessible: true,
  objectiveTitle: 'Scale Vietnam SME Platform',
  quarter: '2027-Q2',
  scope: 'company',
  keyResultTitle: 'Reach 200 active SMEs',
  keyResultProgressPct: '40',
};

const RESTRICTED_ALIGNMENT: ProjectGoalHrAlignment = {
  objectiveId: OBJ_ID,
  keyResultId: null,
  accessible: false,
  objectiveTitle: null,
  quarter: null,
  scope: null,
  keyResultTitle: null,
  keyResultProgressPct: null,
};

const SAMPLE_HR_OPTIONS: HrOkrAlignmentObjective[] = [
  {
    id: OBJ_ID,
    title: 'Scale Vietnam SME Platform',
    quarter: '2027-Q2',
    scope: 'company',
    status: 'active',
    progressPct: '40',
    keyResults: [
      {
        id: KR_ID,
        objectiveId: OBJ_ID,
        title: 'Reach 200 active SMEs',
        progressPct: '40',
        targetValue: '200',
        currentValue: '80',
        unit: 'SMEs',
      },
    ],
  },
];

describe('Wave 27 Slice 1: Direct Project <-> Company OKR UI (#9636)', () => {
  it('renders ProjectHrOkrBadge cleanly for accessible, restricted, and null alignments', () => {
    expect(renderToStaticMarkup(wrap('vi', <ProjectHrOkrBadge alignment={null} />))).toBe('');

    const accessibleHtml = renderToStaticMarkup(
      wrap('vi', <ProjectHrOkrBadge alignment={ACCESSIBLE_ALIGNMENT} testId="okr-badge" />),
    );
    expect(accessibleHtml).toContain('data-testid="okr-badge"');
    expect(accessibleHtml).toContain('2027-Q2 · Scale Vietnam SME Platform');
    expect(accessibleHtml).toContain('Reach 200 active SMEs');
    expect(accessibleHtml).toContain('40%');

    const restrictedViHtml = renderToStaticMarkup(
      wrap('vi', <ProjectHrOkrBadge alignment={RESTRICTED_ALIGNMENT} testId="okr-restricted" />),
    );
    expect(restrictedViHtml).toContain('data-testid="okr-restricted"');
    expect(restrictedViHtml).toContain('OKR Công ty (giới hạn quyền xem)');
    expect(restrictedViHtml).not.toContain(OBJ_ID);

    const restrictedEnHtml = renderToStaticMarkup(
      wrap('en', <ProjectHrOkrBadge alignment={RESTRICTED_ALIGNMENT} testId="okr-restricted" />),
    );
    expect(restrictedEnHtml).toContain('Company OKR (restricted access)');
  });

  it('hides ProjectHrOkrField when HR is unavailable with no link, and shows unlink option when an existing link is stored', () => {
    queryClientState.current.setQueryData(
      ['hr', 'okr', 'alignmentOptions', { includeArchived: false }],
      { available: false, objectives: [] },
    );

    const hiddenHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectHrOkrField
          idPrefix="create"
          objectiveId=""
          keyResultId=""
          onChange={() => undefined}
        />,
      ),
    );
    expect(hiddenHtml).toBe('');

    const hrOffLinkedHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectHrOkrField
          idPrefix="settings"
          objectiveId={OBJ_ID}
          keyResultId={KR_ID}
          currentAlignment={RESTRICTED_ALIGNMENT}
          testIdPrefix="settings-project-hr-okr"
          onChange={() => undefined}
        />,
      ),
    );
    expect(hrOffLinkedHtml).toContain('data-testid="settings-project-hr-okr-field"');
    expect(hrOffLinkedHtml).toContain('data-testid="settings-project-hr-okr-unlink-btn"');
    expect(hrOffLinkedHtml).toContain('OKR Công ty (giới hạn quyền xem)');
  });

  it('renders Objective and Key Result cascade selects when HR options are cached and available', () => {
    queryClientState.current.setQueryData(
      ['hr', 'okr', 'alignmentOptions', { includeArchived: false }],
      { available: true, objectives: SAMPLE_HR_OPTIONS },
    );

    const pickerHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectHrOkrField
          idPrefix="settings"
          objectiveId={OBJ_ID}
          keyResultId={KR_ID}
          currentAlignment={ACCESSIBLE_ALIGNMENT}
          testIdPrefix="settings-project-hr-okr"
          onChange={() => undefined}
        />,
      ),
    );
    expect(pickerHtml).toContain('data-testid="settings-project-hr-okr-objective-select"');
    expect(pickerHtml).toContain('data-testid="settings-project-hr-okr-kr-select"');
    expect(pickerHtml).toContain('2027-Q2 · Scale Vietnam SME Platform (40%)');
    expect(pickerHtml).toContain('Reach 200 active SMEs (40%)');
  });

  it('omits unchanged HR OKR fields from buildProjectDetailsUpdateInput and includes explicit changes or null clears', () => {
    const unchanged = buildProjectDetailsUpdateInput({
      projectId: PROJ_ID,
      name: 'Alpha',
      description: null,
      visibility: 'org',
      currentVisibility: 'org',
      cyclesEnabled: false,
      cycleDurationWeeks: 2,
      pointsEnabled: false,
    });
    expect('hrOkrObjectiveId' in unchanged).toBe(false);
    expect('hrOkrKeyResultId' in unchanged).toBe(false);

    const linked = buildProjectDetailsUpdateInput({
      projectId: PROJ_ID,
      name: 'Alpha',
      description: null,
      visibility: 'org',
      currentVisibility: 'org',
      cyclesEnabled: false,
      cycleDurationWeeks: 2,
      pointsEnabled: false,
      hrOkrObjectiveId: OBJ_ID,
      hrOkrKeyResultId: KR_ID,
    });
    expect(linked.hrOkrObjectiveId).toBe(OBJ_ID);
    expect(linked.hrOkrKeyResultId).toBe(KR_ID);

    const cleared = buildProjectDetailsUpdateInput({
      projectId: PROJ_ID,
      name: 'Alpha',
      description: null,
      visibility: 'org',
      currentVisibility: 'org',
      cyclesEnabled: false,
      cycleDurationWeeks: 2,
      pointsEnabled: false,
      hrOkrObjectiveId: null,
      hrOkrKeyResultId: null,
    });
    expect(cleared.hrOkrObjectiveId).toBeNull();
    expect(cleared.hrOkrKeyResultId).toBeNull();
  });

  it('renders Company OKR column badge and filter dropdown in ProjectPortfolioView', () => {
    const project: ProjectPortfolioItem = {
      id: PROJ_ID,
      name: 'SME Launch Project',
      description: null,
      ownerUserId: null,
      ownerName: null,
      status: 'active',
      visibility: 'org',
      startOn: '2027-04-01',
      targetOn: '2027-06-30',
      derivedStartOn: null,
      derivedTargetOn: null,
      healthStatus: 'on_track',
      hrOkrObjectiveId: OBJ_ID,
      hrOkrKeyResultId: KR_ID,
      hrAlignment: ACCESSIBLE_ALIGNMENT,
      totalTasks: 4,
      completedTasks: 2,
      inProgressTasks: 1,
      overdueTasks: 0,
      completionPct: 50,
      milestones: [],
      budgetSummary: null,
      canManage: true,
      canWrite: true,
      updatedAt: '2027-04-05T00:00:00.000Z',
    };
    const overview: ProjectPortfolioOverviewResult = {
      asOfDate: '2027-04-10',
      projects: [project],
      owners: [],
      workload: [],
      totals: {
        projectCount: 1,
        onTrackCount: 1,
        atRiskCount: 0,
        offTrackCount: 0,
        unsetHealthCount: 0,
        totalTasks: 4,
        completedTasks: 2,
        overdueTasks: 0,
      },
      canWrite: true,
      truncated: false,
    };

    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectPortfolioView
          slug="acme"
          data={overview}
          isPending={false}
          error={null}
          isFetching={false}
          refetch={() => undefined}
          healthFilter="all"
          ownerFilter=""
          hrOkrFilter=""
          hrOkrOptions={SAMPLE_HR_OPTIONS}
          search=""
          includeArchived={false}
          onHealthFilterChange={() => undefined}
          onOwnerFilterChange={() => undefined}
          onHrOkrFilterChange={() => undefined}
          onSearchChange={() => undefined}
          onIncludeArchivedChange={() => undefined}
        />,
      ),
    );
    expect(html).toContain('data-testid="portfolio-hr-okr-filter"');
    expect(html).toContain('OKR Công ty');
    expect(html).toContain(`data-testid="portfolio-okr-badge-${PROJ_ID}"`);
    expect(html).toContain('2027-Q2 · Scale Vietnam SME Platform');
  });
});
