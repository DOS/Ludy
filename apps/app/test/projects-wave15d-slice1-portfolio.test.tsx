// SPDX-License-Identifier: AGPL-3.0-only
// SSR and unit rendering tests for Wave 15D Slice 1 (#7213, Refs #7212):
//   - Projects overview Goal filter & aligned Goal badges (visible when ON, hidden when OFF)
//   - Clickable Project/Milestone chips & per-link progress/overdue breakdown
//   - 1-click Quarter Picker default & selection
//   - Task detail dialog inherited Goal badges
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  ProjectGoalAlignmentBadge,
  ProjectGoalLinkView,
  ProjectGoalListResult,
  ProjectGoalView,
  ProjectListResult,
  ProjectMilestone,
  ProjectSummary,
  ProjectTaskCard,
} from '@ludy/kernel-contract';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    search,
    children,
    ...rest
  }: {
    to?: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
    children?: ReactNode;
    [key: string]: unknown;
  }) => {
    let href = to ?? '#';
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, encodeURIComponent(v));
      }
    }
    if (search && Object.keys(search).length > 0) {
      const qs = new URLSearchParams(search).toString();
      if (qs) href = `${href}?${qs}`;
    }
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
  useNavigate: () => () => Promise.resolve(),
  useParams: () => ({ slug: 'acme' }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched in unit test')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'call') return () => Promise.resolve({});
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { clientForOrg: () => node([]), orpc: node([]), queryClient: queryClientState.current, errorMessage: String };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => v.slice(0, 10),
    dateTime: (v: string) => v,
    time: (v: string) => v.slice(11, 16),
    weekdayShort: () => 'Mon',
    number: (v: number | bigint | string) => String(v),
    money: (v: string) => `${v} VND`,
    aiAmount: (v: string) => v,
  }),
  useLocaleSetting: () => ({ locale: 'vi', setLocale: () => undefined }),
}));

// FormPanel portals to document.body, which renderToStaticMarkup does not emit; render its body inline for SSR assertions.
vi.mock('../src/components/form-panel.tsx', () => ({
  FormPanel: ({
    testId,
    title,
    children,
  }: {
    testId?: string;
    title: string;
    children: ReactNode;
  }) => (
    <div data-testid={testId} aria-label={title}>
      {children}
    </div>
  ),
}));

const {
  GoalQuarterPicker,
  ProjectGoalLinksBreakdown,
  ProjectGoalsPanel,
  currentCalendarQuarter,
  parseQuarterValue,
} = await import('../src/components/project-goals-panel.tsx');
const { EditProjectTaskPanel } = await import('../src/components/project-task-dialog.tsx');
const { ProjectsPage } = await import('../src/routes/projects.tsx');

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const PROJECT_ID = '00000000-0000-4000-8000-000000000101';
const GOAL_1: ProjectGoalAlignmentBadge = {
  id: '00000000-0000-4000-8000-000000000201',
  linkId: '00000000-0000-4000-8000-000000000301',
  title: 'Increase SMB Adoption',
  quarter: '2027-Q2',
  status: 'active',
  progressMode: 'auto_tasks',
  computedProgressPct: '66.67',
};
const GOAL_2: ProjectGoalAlignmentBadge = {
  id: '00000000-0000-4000-8000-000000000202',
  linkId: '00000000-0000-4000-8000-000000000302',
  title: 'Cut Onboarding Time',
  quarter: '2027-Q2',
  status: 'active',
  progressMode: 'auto_tasks',
  computedProgressPct: '50',
};
const GOAL_3: ProjectGoalAlignmentBadge = {
  id: '00000000-0000-4000-8000-000000000203',
  linkId: '00000000-0000-4000-8000-000000000303',
  title: 'Zero Downtime Releases',
  quarter: '2027-Q3',
  status: 'active',
  progressMode: 'auto_tasks',
  computedProgressPct: '25',
};

const LINK_1: ProjectGoalLinkView = {
  id: '00000000-0000-4000-8000-000000000401',
  goalId: GOAL_1.id,
  projectId: PROJECT_ID,
  projectName: 'Core CRM',
  projectStatus: 'active',
  milestoneId: '00000000-0000-4000-8000-000000000501',
  milestoneName: 'Phase 1',
  milestoneStatus: 'open',
  taskId: null,
  taskTitle: null,
  taskStatus: null,
  doneCount: 2,
  totalCount: 3,
  overdueCount: 1,
  progressPct: '66.67',
  canUnlink: true,
  createdAt: '2027-04-01T00:00:00.000Z',
};

const LINK_2: ProjectGoalLinkView = {
  id: '00000000-0000-4000-8000-000000000402',
  goalId: GOAL_1.id,
  projectId: '00000000-0000-4000-8000-000000000102',
  projectName: 'Web Storefront',
  projectStatus: 'active',
  milestoneId: null,
  milestoneName: null,
  milestoneStatus: null,
  taskId: null,
  taskTitle: null,
  taskStatus: null,
  doneCount: 4,
  totalCount: 4,
  overdueCount: 0,
  progressPct: '100',
  canUnlink: false,
  createdAt: '2027-04-02T00:00:00.000Z',
};

const GOAL_VIEW: ProjectGoalView = {
  id: GOAL_1.id,
  parentGoalId: null,
  title: GOAL_1.title,
  description: 'Expand across Vietnam SMEs',
  quarter: '2027-Q2',
  targetDate: '2027-06-30',
  status: 'active',
  health: 'on_track',
  progressMode: 'auto_tasks',
  metricType: 'percent',
  targetValue: null,
  currentValue: null,
  unit: null,
  manualProgressPct: '0',
  computedProgressPct: '85.71',
  visibleDoneCount: 6,
  visibleTotalCount: 7,
  childGoalCount: 0,
  lastCheckinNote: null,
  lastCheckinAt: null,
  lastCheckinBy: null,
  lastCheckinByName: null,
  staleCheckin: false,
  ownerUserId: null,
  ownerName: null,
  hrOkrObjectiveId: null,
  hrOkrKeyResultId: null,
  hrAlignment: null,
  canEdit: true,
  canReassignOwner: true,
  links: [LINK_1, LINK_2],
  createdAt: '2027-04-01T00:00:00.000Z',
  updatedAt: '2027-04-02T00:00:00.000Z',
};

const PROJECT_SUMMARY: ProjectSummary = {
  id: PROJECT_ID,
  name: 'Core CRM',
  description: 'Main CRM delivery',
  ownerUserId: null,
  ownerName: 'Lan',
  status: 'active',
  visibility: 'org',
  memberCount: 3,
  openTaskCount: 2,
  doneTaskCount: 4,
  canManage: true,
  goals: [GOAL_1, GOAL_2, GOAL_3],
  createdAt: '2027-04-01T00:00:00.000Z',
  updatedAt: '2027-04-02T00:00:00.000Z',
};

describe('Projects Wave 15D Slice 1: Goal Portfolio Visibility, Breakdown & Quarter Picker (#7213)', () => {
  it('computes currentCalendarQuarter and parses YYYY-Q[1-4] accurately', () => {
    expect(currentCalendarQuarter(new Date(2027, 0, 15))).toBe('2027-Q1');
    expect(currentCalendarQuarter(new Date(2027, 4, 1))).toBe('2027-Q2');
    expect(currentCalendarQuarter(new Date(2027, 8, 30))).toBe('2027-Q3');
    expect(currentCalendarQuarter(new Date(2027, 11, 8))).toBe('2027-Q4');
    expect(parseQuarterValue('2027-Q2')).toEqual({ year: 2027, quarter: 2 });
    expect(parseQuarterValue('bad')).toBeNull();
  });

  it('renders 1-click GoalQuarterPicker with active quarter pressed and clear button', () => {
    const selectedHtml = renderToStaticMarkup(
      wrap('vi', <GoalQuarterPicker value="2027-Q2" onChange={() => undefined} now={new Date(2027, 4, 1)} />),
    );
    expect(selectedHtml).toContain('project-goal-quarter-picker');
    expect(selectedHtml).toContain('project-goal-quarter-year');
    expect(selectedHtml).toContain('project-goal-quarter-btn-Q2');
    expect(selectedHtml).toContain('aria-pressed="true"');
    expect(selectedHtml).toContain('project-goal-quarter-clear');
    expect(selectedHtml).toContain('2027-Q2');

    const emptyHtml = renderToStaticMarkup(
      wrap('en', <GoalQuarterPicker value="" onChange={() => undefined} now={new Date(2027, 4, 1)} />),
    );
    expect(emptyHtml).toContain('No quarter selected');
    expect(emptyHtml).not.toContain('project-goal-quarter-clear');
  });

  it('renders per-link progress breakdown with clickable project links and overdue badge only when overdue > 0', () => {
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectGoalLinksBreakdown
          goalId={GOAL_1.id}
          progressMode="auto_tasks"
          links={[LINK_1, LINK_2]}
          orgSlug="acme"
        />,
      ),
    );
    expect(html).toContain(`project-goal-breakdown-${GOAL_1.id}`);
    expect(html).toContain(`href="/o/acme/projects/${PROJECT_ID}"`);
    expect(html).toContain('Core CRM · Phase 1');
    expect(html).toContain('66.67%');
    expect(html).toContain(`project-goal-link-overdue-${LINK_1.id}`);
    expect(html).toContain('1 quá hạn');
    expect(html).toContain('Web Storefront');
    expect(html).toContain('100%');
    expect(html).not.toContain(`project-goal-link-overdue-${LINK_2.id}`);
  });

  it('renders clickable Project/Milestone chips and breakdown toggle in ProjectGoalsPanel', () => {
    queryClientState.current.clear();
    const listData: ProjectGoalListResult = {
      goalsEnabled: true,
      canToggleGoals: true,
      canCreateGoals: true,
      hrAvailable: false,
      hrOkrOptions: [],
      goals: [GOAL_VIEW],
    };
    queryClientState.current.setQueryData(
      ['projects', 'goal', 'list', { includeArchived: false, includeHrOptions: true }],
      listData,
    );

    const html = renderToStaticMarkup(wrap('en', <ProjectGoalsPanel orgSlug="acme" />));
    expect(html).toContain(`project-goal-link-nav-${LINK_1.id}`);
    expect(html).toContain(`href="/o/acme/projects/${PROJECT_ID}"`);
    expect(html).toContain(`project-goal-breakdown-toggle-${GOAL_1.id}`);
    expect(html).toContain('Show progress breakdown');
  });

  it('renders Projects overview Goal filter and Goal badges (+overflow) when enabled, and hides them when disabled', () => {
    queryClientState.current.clear();
    const listResOn: ProjectListResult = {
      projects: [PROJECT_SUMMARY],
      canWrite: true,
      goalsEnabled: true,
      truncated: false,
      nextCursor: null,
    };
    queryClientState.current.setQueryData(['projects', 'settings', 'get', {}], { goalsEnabled: true, canToggle: true });
    queryClientState.current.setQueryData(
      ['projects', 'list', { status: ['active', 'on_hold', 'done'] }],
      listResOn,
    );
    queryClientState.current.setQueryData(
      ['projects', 'goal', 'list', { includeArchived: false, includeHrOptions: false }],
      {
        goalsEnabled: true,
        canToggleGoals: true,
        canCreateGoals: true,
        hrAvailable: false,
        hrOkrOptions: [],
        goals: [GOAL_VIEW],
      } satisfies ProjectGoalListResult,
    );

    const onHtml = renderToStaticMarkup(wrap('vi', <ProjectsPage />));
    expect(onHtml).toContain('projects-goal-filter');
    expect(onHtml).toContain('project-card-goals');
    expect(onHtml).toContain(`project-card-goal-${GOAL_1.id}`);
    expect(onHtml).toContain(`project-card-goal-${GOAL_2.id}`);
    expect(onHtml).not.toContain(`project-card-goal-${GOAL_3.id}`);
    expect(onHtml).toContain('project-card-goals-overflow');
    expect(onHtml).toContain('+1');

    const { goals: _omittedGoals, ...projectSummaryWithoutGoals } = PROJECT_SUMMARY;
    queryClientState.current.clear();
    queryClientState.current.setQueryData(['projects', 'settings', 'get', {}], { goalsEnabled: false, canToggle: false });
    queryClientState.current.setQueryData(
      ['projects', 'list', { status: ['active', 'on_hold', 'done'] }],
      {
        projects: [projectSummaryWithoutGoals],
        canWrite: true,
        goalsEnabled: false,
        truncated: false,
        nextCursor: null,
      } satisfies ProjectListResult,
    );

    const offHtml = renderToStaticMarkup(wrap('vi', <ProjectsPage />));
    expect(offHtml).not.toContain('projects-goal-filter');
    expect(offHtml).not.toContain('project-card-goals');
  });

  it('shows deduplicated inherited Goal badges in EditProjectTaskPanel when goalsEnabled is true and hides when false', () => {
    const milestone: ProjectMilestone = {
      id: '00000000-0000-4000-8000-000000000501',
      projectId: PROJECT_ID,
      name: 'Phase 1',
      description: null,
      targetOn: '2027-06-30',
      status: 'open',
      sortKey: '0001',
      createdAt: '2027-04-01T00:00:00.000Z',
      updatedAt: '2027-04-01T00:00:00.000Z',
      taskCount: 3,
      doneTaskCount: 2,
      goals: [GOAL_1],
    };
    const task: ProjectTaskCard = {
      id: '00000000-0000-4000-8000-000000000601',
      title: 'Implement billing sync',
      description: null,
      status: 'in_progress',
      assigneePositionId: null,
      due: null,
      checklist: [],
      tainted: false,
      checkedOut: false,
      commentCount: 0,
      createdAt: '2027-04-01T00:00:00.000Z',
      addedAt: '2027-04-01T00:00:00.000Z',
      milestoneId: milestone.id,
      milestoneName: milestone.name,
    };

    const htmlOn = renderToStaticMarkup(
      wrap(
        'en',
        <EditProjectTaskPanel
          slug="acme"
          projectId={PROJECT_ID}
          canWrite={true}
          task={task}
          seats={[]}
          cyclesEnabled={false}
          pointsEnabled={false}
          githubEnabled={false}
          cycles={[]}
          milestones={[milestone]}
          goalsEnabled={true}
          projectGoals={[GOAL_1, GOAL_2]}
          onOpenChange={() => undefined}
        />,
      ),
    );
    expect(htmlOn).toContain('task-dialog-inherited-goals');
    expect(htmlOn).toContain(`task-dialog-goal-badge-${GOAL_1.id}`);
    expect(htmlOn).toContain(`task-dialog-goal-badge-${GOAL_2.id}`);
    expect(htmlOn).toContain('href="/o/acme/projects?tab=goals"');
    // GOAL_1 appears only once even though aligned at both milestone and project level.
    expect(htmlOn.split(`task-dialog-goal-badge-${GOAL_1.id}`).length - 1).toBe(1);

    const htmlOff = renderToStaticMarkup(
      wrap(
        'en',
        <EditProjectTaskPanel
          slug="acme"
          projectId={PROJECT_ID}
          canWrite={true}
          task={task}
          seats={[]}
          cyclesEnabled={false}
          pointsEnabled={false}
          githubEnabled={false}
          cycles={[]}
          milestones={[milestone]}
          goalsEnabled={false}
          projectGoals={[GOAL_1, GOAL_2]}
          onOpenChange={() => undefined}
        />,
      ),
    );
    expect(htmlOff).not.toContain('task-dialog-inherited-goals');
  });
});
