// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for Sprint Delivery Analytics CSV export (formula-safe + BOM),
// semantic data tables, AI-off parity, hidden entity banner, mobile target sizes, and Vy insights (#6487).
import { QueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { renderLazyToStaticMarkup } from './render-lazy.ts';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectBoard,
  ProjectCycle,
  ProjectCycleListResult,
  ProjectDeliveryAnalytics,
  ProjectSavedView,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildAnalyticsNoteDraftSeed,
  buildDeliveryAnalyticsCsvFilename,
  csvFormulaSafeCell,
  serializeDeliveryAnalyticsCsv,
} from '../src/lib/projects-analytics.ts';

const authState = vi.hoisted(() => ({ modules: ['projects', 'notes'] as string[] }));
vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: authState.modules }),
}));

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));
vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not mocked')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { clientForOrg: () => node([]), orpc: node([]), queryClient: queryClientState.current, errorMessage: String };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'demo-org', id: '00000000-0000-4000-8000-000000000001' }),
    useNavigate: () => () => Promise.resolve(),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to: string; 'data-testid'?: string; className?: string }) =>
      createElement('a', { href: to, 'data-testid': rest['data-testid'], className: rest.className }, children),
  };
});

const { QueryClientProvider } = await import('@tanstack/react-query');
const { ProjectDeliveryAnalyticsPanel } = await import('../src/components/project-delivery-analytics-panel.tsx');
const { ProjectSavedViewsBar } = await import('../src/components/project-saved-views-bar.tsx');
const { ProjectDetailView } = await import('../src/routes/projects.tsx');

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const PROJECT_ID = '00000000-0000-4000-8000-000000000001';
const CYCLE_ID = '00000000-0000-4000-8000-000000000011';

function sampleCycle(): ProjectCycle {
  return {
    id: CYCLE_ID,
    projectId: PROJECT_ID,
    number: 4,
    name: 'Sprint 4',
    goal: 'Delivery Pro launch',
    status: 'active',
    startsOn: '2027-03-01',
    endsOn: '2027-03-14',
    startedAt: '2027-03-01T02:00:00.000Z',
    completedAt: null,
    createdAt: '2027-02-28T01:00:00.000Z',
    updatedAt: '2027-03-01T02:00:00.000Z',
    totalTasks: 5,
    openTasks: 2,
    doneTasks: 3,
    cancelledTasks: 0,
    totalPoints: 13,
    donePoints: 8,
  };
}

function sampleAnalytics(over: Partial<ProjectDeliveryAnalytics> = {}): ProjectDeliveryAnalytics {
  return {
    projectId: PROJECT_ID,
    projectName: 'Web Ban Hang',
    projectStatus: 'active',
    cyclesEnabled: true,
    pointsEnabled: true,
    windowCycles: 12,
    selectedCycle: sampleCycle(),
    burndown: [
      { date: '2027-03-01', idealRemainingTasks: 5, idealRemainingPoints: 13, remainingTasks: 5, remainingPoints: 13 },
      { date: '2027-03-02', idealRemainingTasks: 2.5, idealRemainingPoints: 6.5, remainingTasks: 2, remainingPoints: 5 },
    ],
    velocity: [
      {
        cycleId: '00000000-0000-4000-8000-000000000099',
        number: 3,
        name: 'Sprint 3',
        startsOn: '2027-02-15',
        endsOn: '2027-02-28',
        completedTasks: 4,
        totalTasks: 5,
        completedPoints: 8,
        committedPoints: 10,
      },
    ],
    averageVelocityTasks: 4,
    averageVelocityPoints: 8,
    scopeCreep: {
      committedTasks: 4,
      committedPoints: 10,
      addedMidSprintTasks: 1,
      addedMidSprintPoints: 3,
      removedTasks: 0,
      removedPoints: 0,
      carriedOverTasks: 0,
      carriedOverPoints: 0,
    },
    predictability: {
      averagePredictabilityPct: 80,
      cycles: [
        {
          cycleId: '00000000-0000-4000-8000-000000000099',
          number: 3,
          name: 'Sprint 3',
          committedPoints: 10,
          completedPoints: 8,
          committedTasks: 5,
          completedTasks: 4,
          ratioPct: 80,
        },
      ],
    },
    leadTime: {
      completedCount: 4,
      medianHours: 14.5,
      p75Hours: 22,
    },
    distribution: {
      byPriority: [
        { priority: 'none', totalCount: 1, openCount: 0, doneCount: 1, totalPoints: 2 },
        { priority: 'low', totalCount: 0, openCount: 0, doneCount: 0, totalPoints: 0 },
        { priority: 'medium', totalCount: 2, openCount: 1, doneCount: 1, totalPoints: 5 },
        { priority: 'high', totalCount: 2, openCount: 1, doneCount: 1, totalPoints: 6 },
        { priority: 'urgent', totalCount: 0, openCount: 0, doneCount: 0, totalPoints: 0 },
      ],
      byIssueType: [
        { issueType: 'task', totalCount: 2, openCount: 1, doneCount: 1, totalPoints: 5 },
        { issueType: 'bug', totalCount: 2, openCount: 1, doneCount: 1, totalPoints: 5 },
        { issueType: 'feature', totalCount: 1, openCount: 0, doneCount: 1, totalPoints: 3 },
        { issueType: 'improvement', totalCount: 0, openCount: 0, doneCount: 0, totalPoints: 0 },
      ],
      byMilestone: [
        {
          milestoneId: '00000000-0000-4000-8000-000000000077',
          name: 'v1.0 Milestone',
          status: 'open',
          targetOn: '2027-03-30',
          totalCount: 5,
          openCount: 2,
          doneCount: 3,
          totalPoints: 13,
        },
      ],
      overdueCount: 1,
      blockedCount: 1,
      stalledPrCount: 2,
    },
    hiddenByEntityCount: 0,
    ...over,
  };
}

describe('Projects Delivery Pro Slice 2 CSV & UI (#6487, ADR-0065)', () => {
  beforeEach(() => {
    authState.modules = ['projects', 'notes'];
    queryClientState.current.clear();
  });

  it('neutralizes formula injection characters (=, +, -, @, tab, CR, leading spaces) and emits UTF-8 BOM + safe filename', () => {
    expect(csvFormulaSafeCell('=cmd|calc')).toBe("'=cmd|calc");
    expect(csvFormulaSafeCell('+1+1')).toBe("'+1+1");
    expect(csvFormulaSafeCell('-2+3')).toBe("'-2+3");
    expect(csvFormulaSafeCell('@SUM(A1:A2)')).toBe("'@SUM(A1:A2)");
    expect(csvFormulaSafeCell('\t=1')).toBe("'\t=1");
    expect(csvFormulaSafeCell('\r=1')).toBe('"\'\r=1"');
    expect(csvFormulaSafeCell('  =HYPERLINK("http://evil")')).toBe('"\'  =HYPERLINK(""http://evil"")"');
    expect(csvFormulaSafeCell('\n  +cmd')).toBe('"\'\n  +cmd"');
    expect(csvFormulaSafeCell('\t  @SUM(1)')).toBe("'\t  @SUM(1)");
    expect(csvFormulaSafeCell('\u00a0=cmd')).toBe("'\u00a0=cmd");
    expect(csvFormulaSafeCell('\t\t=1')).toBe("'\t\t=1");
    expect(csvFormulaSafeCell('\u200b+2')).toBe("'\u200b+2");
    expect(csvFormulaSafeCell('\v=1')).toBe("'\v=1");
    expect(csvFormulaSafeCell('\f-1')).toBe("'\f-1");
    expect(csvFormulaSafeCell('normal, "quoted"')).toBe('"normal, ""quoted"""');

    const hostileAnalytics = sampleAnalytics({
      projectName: '=IMPORTXML("http://evil.test","//a")',
      predictability: {
        averagePredictabilityPct: 80,
        cycles: [
          {
            cycleId: '00000000-0000-4000-8000-000000000099',
            number: 1,
            name: '+Injected Cycle',
            committedPoints: 5,
            completedPoints: 4,
            committedTasks: 2,
            completedTasks: 2,
            ratioPct: 80,
          },
        ],
      },
      distribution: {
        ...sampleAnalytics().distribution,
        byMilestone: [
          {
            milestoneId: '00000000-0000-4000-8000-000000000077',
            name: '@attacker',
            status: 'open',
            targetOn: null,
            totalCount: 1,
            openCount: 1,
            doneCount: 0,
            totalPoints: 2,
          },
        ],
      },
    });

    const csv = serializeDeliveryAnalyticsCsv(hostileAnalytics, 'vi');
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain(`"'=IMPORTXML(""http://evil.test"",""//a"")"`);
    expect(csv).toContain(`'@attacker`);
    expect(buildDeliveryAnalyticsCsvFilename('Dự án Thanh Toán 2027!', '2027-03-10')).toBe(
      'ludy-delivery-analytics-du-an-thanh-toan-2027-2027-03-10.csv',
    );
  });

  it('builds prefixed AI note draft seed for explicit human confirmation', () => {
    const seed = buildAnalyticsNoteDraftSeed(
      {
        ai: 'used',
        status: 'used',
        summary: 'Tom tat',
        risks: [],
        bottlenecks: [],
        retroSummary: 'Retro',
        suggestedNoteTitle: 'Sprint 4 Recap',
        suggestedNoteBody: '- Item 1',
      },
      sampleAnalytics(),
      '[Bản nháp AI]',
    );
    expect(seed.title).toBe('[Bản nháp AI] Sprint 4 Recap');
    expect(seed.body).toBe('- Item 1');
  });

  it('renders deterministic Analytics panel cleanly in Vietnamese and English with AI-off parity, semantic tables, and hidden entity notice', () => {
    const analytics = sampleAnalytics({ hiddenByEntityCount: 2 });
    queryClientState.current.setQueryData(
      ['projects', 'deliveryAnalytics', { projectId: PROJECT_ID, cycleId: CYCLE_ID, windowCycles: 12 }],
      analytics,
    );
    queryClientState.current.setQueryData(['ai', 'meter', { module: 'projects' }], {
      aiOn: false,
      state: 'stop',
      resetAt: null,
      percent: null,
    });

    const viHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectDeliveryAnalyticsPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          projectStatus="active"
          projectVisibility="org"
          canWrite={true}
          cycles={[sampleCycle()]}
          selectedCycleId={CYCLE_ID}
          onSelectCycleId={() => undefined}
        />,
      ),
    );
    expect(viHtml).toContain('project-delivery-analytics-panel');
    expect(viHtml).toContain('analytics-hidden-entity-banner');
    expect(viHtml).toContain('analytics-burndown-svg');
    expect(viHtml).toContain('analytics-predictability-svg');
    expect(viHtml).toContain('analytics-burndown-table');
    expect(viHtml).toContain('analytics-predictability-table');
    expect(viHtml).toContain('analytics-distribution-table');
    expect(viHtml).toContain('data-ai-blocked="off"');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('Phân tích tiến độ');
    expect(viHtml).toContain('80%');

    const enHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectDeliveryAnalyticsPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          projectStatus="active"
          projectVisibility="org"
          canWrite={true}
          cycles={[sampleCycle()]}
          selectedCycleId={CYCLE_ID}
          onSelectCycleId={() => undefined}
        />,
      ),
    );
    expect(enHtml).toContain('Delivery analytics');
    expect(enHtml).toContain('Export CSV');
  });

  it('renders Analytics tab inside ProjectDetailView and mounts ProjectDeliveryAnalyticsPanel when initialView is analytics', async () => {
    const cycle = sampleCycle();
    const board: ProjectBoard = {
      project: {
        id: PROJECT_ID,
        name: 'Dự án Pro',
        description: null,
        ownerUserId: null,
        ownerName: null,
        status: 'active',
        visibility: 'org',
        cyclesEnabled: true,
        cycleDurationWeeks: 2,
        pointsEnabled: true,
        canManage: true,
        canWrite: true,
        createdAt: '2027-03-01T01:00:00.000Z',
        updatedAt: '2027-03-01T01:00:00.000Z',
      },
      members: [],
      seats: [],
      isTeamOrg: true,
      viewerHasSeat: true,
      tasks: [],
      activeCycle: cycle,
      totalVisible: 0,
      hiddenByEntityCount: 0,
      truncated: false,
    };
    const cyclesList: ProjectCycleListResult = {
      cycles: [cycle],
      backlogTaskCount: 0,
      backlogPoints: 0,
      hiddenByEntityCount: 0,
      truncated: false,
    };
    queryClientState.current.setQueryData(['projects', 'board', { projectId: PROJECT_ID }], board);
    queryClientState.current.setQueryData(['projects', 'listCycles', { projectId: PROJECT_ID }], cyclesList);
    queryClientState.current.setQueryData(
      ['projects', 'deliveryAnalytics', { projectId: PROJECT_ID, windowCycles: 12 }],
      sampleAnalytics(),
    );

    const html = await renderLazyToStaticMarkup(wrap('vi', <ProjectDetailView initialView="analytics" />));
    expect(html).toContain('project-tabs-more-trigger');
    expect(html).toContain('data-active-tab="analytics"');
    expect(html).toContain('project-delivery-analytics-panel');
    expect(html).toContain('project-saved-views-bar');
    expect(html).not.toContain('project-seat-filter');
  });

  it('allows saving a new Analytics saved view in ProjectSavedViewsBar even when other saved views exist and filters are empty', () => {
    const existingViews: ProjectSavedView[] = [
      {
        id: '00000000-0000-4000-8000-000000000055',
        projectId: PROJECT_ID,
        name: 'Board Default',
        viewMode: 'board',
        filters: {},
        sort: null,
        shared: false,
        ownerId: 'u1',
        mine: true,
        canChange: true,
        updatedAt: '2027-03-01T00:00:00.000Z',
      },
    ];
    queryClientState.current.setQueryData(['projects', 'savedView', 'list', { projectId: PROJECT_ID }], {
      views: existingViews,
    });

    const analyticsHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectSavedViewsBar
          slug="demo-org"
          projectId={PROJECT_ID}
          viewMode="analytics"
          filters={{}}
          sort={null}
          onApply={() => undefined}
        />,
      ),
    );
    expect(analyticsHtml).toContain('data-testid="project-saved-view-save"');

    const boardHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectSavedViewsBar
          slug="demo-org"
          projectId={PROJECT_ID}
          viewMode="board"
          filters={{}}
          sort={null}
          onApply={() => undefined}
        />,
      ),
    );
    expect(boardHtml).not.toContain('data-testid="project-saved-view-save"');
  });
});
